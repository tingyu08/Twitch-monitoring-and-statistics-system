/**
 * Twurple Chat Service
 *
 * 使用 @twurple/chat 提供 Twitch 聊天監聽功能：
 * - 連接到頻道聊天室
 * - 監聯訊息事件
 * - 處理訂閱、Cheer 等互動事件
 */

import { logger, twurpleLoggerOptions } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { TimeoutError, withTimeout } from "../utils/timeout.utils";
import { retryDatabaseOperation } from "../utils/db-retry";
import { viewerMessageRepository } from "../modules/viewer/viewer-message.repository";
import { prisma } from "../db/prisma";
import { decryptToken, encryptToken } from "../utils/crypto.utils";
import { TokenStatus } from "./token-validation.service";
import { isRefreshTokenInvalidError, refreshAndPersistToken } from "./token-refresh";
import { pickActiveStreamerToken } from "./twitch-token-picker";
import { revokeRefreshedTokensAfterRowDeleted } from "./twitch-token-revocation";
import type {
  ChatClientInterface,
  TwitchChatMessage,
  TwitchSubInfo,
  TwitchGiftSubInfo,
  TwitchRaidInfo,
} from "../types/twurple-chat.types";
import { importTwurpleAuth, importTwurpleChat } from "../utils/dynamic-import";
import { describeTwitchError, isAuthError } from "../utils/twitch-auth-error";

// ========== 服務實作 ==========

import { webSocketGateway } from "./websocket.gateway";
import { distributedCoordinator } from "./distributed-coordinator";

// ========== 熱度追蹤設定 ==========
const HEAT_WINDOW_MS = 5000; // 5秒視窗
const HEAT_THRESHOLD_MSG = 50; // 5秒內超過50則訊息視為有熱度
const HEAT_COOLDOWN_MS = 30000; // 冷卻時間 30秒
const HEAT_CLEANUP_INTERVAL_MS = 30000; // Zeabur 免費層: 每 30 秒清理一次
const HEAT_STALE_THRESHOLD_MS = 30000; // Zeabur 免費層: 超過 30 秒沒活動即清理

// P1 Fix: channelIdCache 大小限制（避免無限增長）
const MAX_CHANNEL_ID_CACHE_SIZE = 500;

// P0 Memory Safety: 時間戳數組最大長度限制（避免高流量頻道記憶體洩漏）
const MAX_TIMESTAMPS_PER_CHANNEL = 1000;

// 第 3 輪審查 M5：背景重試間隔。初始化失敗（無可用 token、auth 失敗、
// 最後一次重試也失敗）後 5 分鐘再試一次，讓主播重新登入後不用重啟就能恢復。
const CHAT_RETRY_DELAY_MS = 5 * 60 * 1000;

export class TwurpleChatService {
  private chatClient: ChatClientInterface | null = null;
  private channels: Set<string> = new Set();
  private isConnected = false;
  private ownChannelName: string | null = null; // MD：協調器重試成功後補加入用
  private notInitializedWarned = false; // 避免重複警告
  private reconnectInFlight = false;
  // 第 6 輪審查 IS：連線世代。斷線時 Twurple 清掉排隊中的 JOIN 且
  // promise 永不結束，rejoin 迴圈靠世代中止、join 靠逾時脫困。
  private connectionGeneration = 0;
  // 第 6 輪審查 JD：同頻道 in-flight join 共用同一 promise，
  // 避免逾時晚到 PART 把後來 join 追蹤中的頻道踢掉
  private pendingJoins: Map<
    string,
    { promise: Promise<void>; generation: number; waiters: number; claimed: boolean }
  > = new Map();
  // 第 6 輪審查 CN：是否已跑過 initialize（供 /api/health 判斷聊天監聽停用/失敗）。
  private initAttempted = false;

  // 熱度追蹤：channelName -> timestamps[]
  private messageTimestamps: Map<string, number[]> = new Map();
  // 熱度視窗起點索引：channelName -> startIndex（避免每則訊息都 splice/findIndex）
  private heatWindowStartIndex: Map<string, number> = new Map();
  // 熱度冷卻：channelName -> lastAlertTime
  private lastHeatAlert: Map<string, number> = new Map();
  // P1 Memory: Cleanup interval reference
  private cleanupInterval: NodeJS.Timeout | null = null;
  // P1 Optimization: channelName -> channelId cache for room-based broadcasting
  private channelIdCache: Map<string, string> = new Map();
  // 第 6 輪審查 KV：查無頻道的負快取（channelName -> 到期 epoch ms）與
  // in-flight 查詢合併。bot 殘留在 DB 已無 Channel 列的聊天室時，熱度
  // 路徑每則訊息都打一次 findFirst；負快取 60 秒 + 合併同時查詢擋下。
  private channelIdNegativeCache: Map<string, number> = new Map();
  private channelIdInFlight: Map<string, Promise<string | null>> = new Map();
  // 第 3 輪審查 M5：初始化失敗後的背景重試 timer（disconnect 時清除）。
  private retryTimer: NodeJS.Timeout | null = null;
  // 第 3 輪審查 M5：防止 initialize() 重入（timer 觸發時若還在初始化就跳過）。
  private initializing = false;
  // 第 3 輪審查 M5：目前聊天 bot 用的 token id（auth 失敗時標記用）。
  private currentTokenId: string | null = null;
  // 第 3 輪審查 M5：onAuthenticationFailure 可能連續觸發多次，只處理第一次。
  private handlingAuthFailure = false;

  constructor() {
    // P1 Memory: Start periodic cleanup to prevent unbounded Map growth
    this.startCleanupInterval();
  }

  /**
   * P1 Memory: Periodic cleanup of stale heat tracking data
   * Prevents messageTimestamps and lastHeatAlert Maps from growing unbounded
   */
  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      this.cleanupStaleHeatData();
    }, HEAT_CLEANUP_INTERVAL_MS);

    // Don't prevent Node.js from exiting
    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }
  }

  /**
   * P1 Memory: Clean up heat tracking data for inactive channels
   */
  private cleanupStaleHeatData(): void {
    const now = Date.now();
    const staleThreshold = now - HEAT_STALE_THRESHOLD_MS;
    let cleanedChannels = 0;

    // Clean messageTimestamps - remove channels with no recent activity
    for (const [channelName, timestamps] of this.messageTimestamps.entries()) {
      // If no timestamps or all timestamps are old, remove the entry
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] < staleThreshold) {
        this.messageTimestamps.delete(channelName);
        this.heatWindowStartIndex.delete(channelName);
        this.lastHeatAlert.delete(channelName); // Also clean alert tracking
        this.channelIdCache.delete(channelName); // Also clean channelId cache
        this.channelIdNegativeCache.delete(channelName);
        cleanedChannels++;
      }
    }

    // Clean orphaned lastHeatAlert entries (channels not in messageTimestamps)
    for (const channelName of this.lastHeatAlert.keys()) {
      if (!this.messageTimestamps.has(channelName)) {
        this.lastHeatAlert.delete(channelName);
      }
    }

    // 第 6 輪審查 KV：清掉到期的負快取，避免陌生頻道名累積
    for (const [channelName, expiresAt] of this.channelIdNegativeCache.entries()) {
      if (expiresAt <= now) {
        this.channelIdNegativeCache.delete(channelName);
      }
    }

    if (cleanedChannels > 0) {
      logger.debug(
        "Twurple Chat",
        `已清理 ${cleanedChannels} 個非活躍頻道的聊天室熱度資料，` +
          `目前仍追蹤 ${this.messageTimestamps.size} 個頻道`
      );
    }
  }

  /**
   * P1 Optimization: Get channelId from cache or database
   * P1 Fix: Implements LRU-like eviction when cache exceeds MAX_CHANNEL_ID_CACHE_SIZE
   */
  private async getChannelId(channelName: string): Promise<string | null> {
    const normalizedName = channelName.toLowerCase();

    // Check cache first - if found, refresh by re-setting (LRU behavior)
    const cached = this.channelIdCache.get(normalizedName);
    if (cached) {
      // Move to end (most recently used) by deleting and re-adding
      this.channelIdCache.delete(normalizedName);
      this.channelIdCache.set(normalizedName, cached);
      return cached;
    }

    // 第 6 輪審查 KV：負快取未到期直接回 null，不打 DB
    const negativeExpiresAt = this.channelIdNegativeCache.get(normalizedName);
    if (negativeExpiresAt !== undefined && negativeExpiresAt > Date.now()) {
      return null;
    }

    // 第 6 輪審查 KV：同頻道同時查詢合併成一次
    const inFlight = this.channelIdInFlight.get(normalizedName);
    if (inFlight) {
      return inFlight;
    }

    const query = (async (): Promise<string | null> => {
      try {
        const channel = await prisma.channel.findFirst({
          where: { channelName: normalizedName },
          orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // UY：同名舊頻道不可搶先
          select: { id: true },
        });

        if (channel) {
          this.channelIdNegativeCache.delete(normalizedName);
          // P1 Fix: Evict oldest entries if cache is full (LRU eviction)
          if (this.channelIdCache.size >= MAX_CHANNEL_ID_CACHE_SIZE) {
            const oldestKey = this.channelIdCache.keys().next().value;
            if (oldestKey) {
              this.channelIdCache.delete(oldestKey);
            }
          }
          this.channelIdCache.set(normalizedName, channel.id);
          return channel.id;
        }

        // 查無頻道：寫 60 秒負快取（DB 錯誤不寫，見 catch）
        if (this.channelIdNegativeCache.size >= MAX_CHANNEL_ID_CACHE_SIZE) {
          const oldestKey = this.channelIdNegativeCache.keys().next().value;
          if (oldestKey) {
            this.channelIdNegativeCache.delete(oldestKey);
          }
        }
        this.channelIdNegativeCache.set(normalizedName, Date.now() + 60_000);
      } catch (error) {
        logger.error("Twurple Chat", `查詢 channelId 失敗：${channelName}`, error);
      }
      return null;
    })();

    this.channelIdInFlight.set(normalizedName, query);
    try {
      return await query;
    } finally {
      // 第 6 輪審查 KV：in-flight 必須清除，失敗結果不能被後來者共用
      this.channelIdInFlight.delete(normalizedName);
    }
  }

  // ... (省略 initialize 等方法，保持不變)

  // ... (保留 initialize method)

  /**
   * 初始化並連接到 Twitch 聊天（帶重試機制）
   * 第 3 輪審查 M5：auth 失敗的 token 標 INVALID 後換下一筆再試；沒有可用
   * token 或最後一次重試也失敗時，排 5 分鐘後的背景重試（主播重新登入後
   * 不用重啟就能恢復）。timeout 類錯誤維持原本的退避重試（同一筆 token）。
   * @param maxRetries timeout 類錯誤的最大重試次數
   * @param retryDelayMs timeout 類錯誤的重試延遲（毫秒）
   */
  public async initialize(maxRetries = 3, retryDelayMs = 5000): Promise<void> {
    if (this.initializing) return;
    // 第 5 輪審查 AS：先設旗標再 await 檢查，否則兩個 initialize 同時
    // 進來都會通過防重入、交錯 quit 對方的 client。
    this.initializing = true;
    this.initAttempted = true;
    try {
      // 第 5 輪審查 AM：已連線且目前 token 列仍存在且 active 就不要重建。
      // 每次登入都呼叫 initialize，舊寫法每次多開一條 IRC 連線、舊的不關，
      // 訊息被多條連線重複計數。token 列被重新登入 deleteMany 換掉時，
      // currentTokenId 指向不存在的列，必須重建。
      if (this.isConnected && this.chatClient && this.currentTokenId) {
        const current = await prisma.twitchToken.findUnique({
          where: { id: this.currentTokenId },
          select: { status: true },
        });
        if (current?.status === TokenStatus.ACTIVE) {
          return;
        }
      }
      // 第 6 輪審查 CI：統一登入下每位登入者的 token 都是 ownerType "streamer"，
      // 未指定 bot 擁有者時舊寫法會任挑一位使用者的 token 連 IRC 並加入最多 80 個頻道
      // （冒用身分、未揭露）。現在必須設 TWITCH_CHAT_BOT_STREAMER_ID；未設定時停用聊天監聽。
      // 非 production 可用 TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true 顯式開啟舊的便利行為
      //（僅限本機開發資料庫，勿對含真實使用者的資料庫開啟）。env 不會在執行中改變，不排重試。
      const botStreamerId = process.env.TWITCH_CHAT_BOT_STREAMER_ID?.trim() || null;
      const devAllowAnyOwner =
        process.env.NODE_ENV !== "production" &&
        process.env.TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN === "true";
      if (!botStreamerId) {
        if (!devAllowAnyOwner) {
          logger.warn(
            "Twurple Chat",
            "未設定 TWITCH_CHAT_BOT_STREAMER_ID，聊天室監聽已停用（不會借用任何登入使用者的 token）。"
          );
          return;
        }
        logger.warn(
          "Twurple Chat",
          "TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true：開發模式下改用任一登入者的 token 連聊天室，" +
            "請勿對含真實使用者的資料庫開啟。"
        );
      }

      const triedTokenIds: string[] = [];
      let timeoutAttempts = 0;

      while (true) {
        let tokenRecord: Awaited<ReturnType<typeof pickActiveStreamerToken>>;
        try {
          tokenRecord = await pickActiveStreamerToken({
            streamerId: botStreamerId,
            excludeIds: triedTokenIds,
            devAllowAnyOwner,
          });
        } catch (error) {
          // 查 token 時 DB 出錯：記 log、排背景重試，不要把錯誤丟回啟動流程。
          logger.error("Twurple Chat", "查詢聊天 bot token 失敗", error);
          this.scheduleRetry();
          return;
        }

        if (!tokenRecord || !tokenRecord.refreshToken) {
          logger.warn(
            "Twurple Chat",
            "資料庫中找不到可用的使用者 Token，請先登入 Twitch。聊天室監聽已停用。"
          );
          this.scheduleRetry();
          return;
        }

        try {
          await this.initializeInternal(tokenRecord);
          return; // 成功則直接返回
        } catch (error) {
          if (isAuthError(error)) {
            // auth 失敗的 token 標 INVALID，下次不再先挑到它；換下一筆再試。
            triedTokenIds.push(tokenRecord.id);
            await this.markTokenInvalid(tokenRecord.id);
            continue;
          }

          const errorMessage = error instanceof Error ? error.message : String(error);
          // OW：withTimeout 丟 TimeoutError（訊息 "timed out" 不含
          // "timeout"），以型別判斷才走退避重試而非等 5 分鐘背景重試
          const isRetryable =
            error instanceof TimeoutError ||
            errorMessage.includes("timeout") ||
            errorMessage.includes("ETIMEDOUT") ||
            errorMessage.includes("ECONNRESET") ||
            errorMessage.includes("Connect Timeout") ||
            errorMessage.includes("UND_ERR");

          if (isRetryable && timeoutAttempts < maxRetries - 1) {
            timeoutAttempts += 1;
            const delay = retryDelayMs * timeoutAttempts; // 指數退避：5s, 10s
            logger.warn(
              "Twurple Chat",
              `初始化失敗 (${errorMessage.substring(0, 50)}...)，重試 ${timeoutAttempts}/${maxRetries}，等待 ${delay / 1000}s`
            );
            await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }

          // 最後一次嘗試失敗或非可重試錯誤：排背景重試，不再無限期停擺。
          logger.error("Twurple Chat", "連接 Twitch Chat 失敗", error);
          this.isConnected = false;
          this.scheduleRetry();
          return;
        }
      }
    } finally {
      this.initializing = false;
    }
  }

  /**
   * 排背景重試（第 3 輪審查 M5）。只排一個；`unref()` 避免擋住行程退出；
   * `disconnect()` 時清除。
   */
  private scheduleRetry(delayMs = CHAT_RETRY_DELAY_MS): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.initialize();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /**
   * 把一筆 token 標成 INVALID（第 3 輪審查 M5）。只改 status，不動
   * failureCount（那是驗證排程的計數）。
   */
  private async markTokenInvalid(tokenId: string): Promise<void> {
    try {
      await prisma.twitchToken.update({
        where: { id: tokenId },
        data: { status: TokenStatus.INVALID },
      });
      logger.warn("Twurple Chat", `Token ${tokenId} 已標記為 invalid`);
    } catch (error) {
      logger.error("Twurple Chat", `標記 token ${tokenId} 為 invalid 失敗`, error);
    }
  }

  /**
   * 內部初始化邏輯（不帶重試）
   */
  private async initializeInternal(
    tokenRecord: NonNullable<Awaited<ReturnType<typeof pickActiveStreamerToken>>>
  ): Promise<void> {
    const { ChatClient } = await importTwurpleChat();

    this.currentTokenId = tokenRecord.id;

    const clientId = process.env.TWITCH_CLIENT_ID || "";
    const clientSecret = process.env.TWITCH_CLIENT_SECRET || "";

    if (!clientId || !clientSecret) {
      logger.warn(
        "Twurple Chat",
        "缺少 TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET，聊天室監聽已停用。"
      );
      return;
    }

    // 解密 Token
    const accessToken = decryptToken(tokenRecord.accessToken);
    const refreshToken = decryptToken(tokenRecord.refreshToken);

    const { RefreshingAuthProvider } = await importTwurpleAuth();

    const authProvider = new RefreshingAuthProvider({
      clientId,
      clientSecret,
    });

    // 設定 Token 刷新回調（刷新後更新資料庫）
    authProvider.onRefresh(
      async (
        userId: string,
        newTokenData: import("../types/twitch.types").TwurpleRefreshCallbackData
      ) => {
        // 第 6 輪審查 JM：Twurple 不 await 回調，DB 失敗不可變
        // unhandledRejection；寫入走 retryDatabaseOperation
        try {
          // 第 6 輪審查 DP：info log 不帶 userId，只記事件
          logger.info("Twurple Chat", "Token 已刷新");

          // 更新資料庫中的 Token（列可能已被重新登入換掉，P2025 不要炸掉）
          const updated = await retryDatabaseOperation(() =>
            prisma.twitchToken.updateMany({
              where: { id: tokenRecord.id },
              data: {
                accessToken: encryptToken(newTokenData.accessToken),
                refreshToken: newTokenData.refreshToken
                  ? encryptToken(newTokenData.refreshToken)
                  : tokenRecord.refreshToken,
                expiresAt: newTokenData.expiresIn
                  ? new Date(Date.now() + newTokenData.expiresIn * 1000)
                  : null,
                // 第 3 輪審查 M5：刷新成功也要把狀態寫回 active、failureCount
                // 歸零，否則驗證排程之前標的 invalid 會一直留在 DB 上。
                status: TokenStatus.ACTIVE,
                failureCount: 0,
              },
            })
          );
          if (updated.count === 0) {
            // 第 6 輪審查 GK：列已被登出/刪帳刪除，撤銷新 token
            await revokeRefreshedTokensAfterRowDeleted(
              newTokenData.accessToken,
              newTokenData.refreshToken,
              { streamerId: tokenRecord.streamerId, viewerId: tokenRecord.viewerId }
            );
          }
        } catch (error) {
          logger.error("Twurple Chat", "刷新後 Token 寫入 DB 失敗", error);
        }
      }
    );

    // 第 3 輪審查 M5：刷新失敗回調。之前 provider 沒有註冊這個，刷新失敗
    // 時只會靜默斷線、DB 狀態不更新。
    authProvider.onRefreshFailure(async (_userId: string, error: Error) => {
      // 舊 client 的 authProvider 失敗不能斷掉新 client（AM handler 身分檢查）
      if (this.currentTokenId !== tokenRecord.id) return;
      // 第 6 輪審查 DK：原始 Error 會帶 client_secret/refresh_token，只記 name/statusCode
      logger.error("Twurple Chat", "Token 刷新失敗", describeTwitchError(error));
      // 只有 400/401 才認定 refresh token 已死；其他錯誤只記 log。
      if (isAuthError(error)) {
        await this.markTokenInvalid(tokenRecord.id);
      }
      // SO：await 期間已換新 token/client 不可斷新連線
      if (this.currentTokenId !== tokenRecord.id) return;
      await this.disconnect();
      this.scheduleRetry();
    });

    // 添加使用者的 Token（這是可能超時的步驟）
    // 第 6 輪審查 OU：比照 OP 包 15s 逾時，半開連線不卡 initializing
    // 與啟動流程約 300 秒；逾時訊息含 timeout 走既有退避重試。
    await withTimeout(
      authProvider.addUserForToken(
        {
          accessToken,
          refreshToken,
          expiresIn: tokenRecord.expiresAt
            ? Math.floor((tokenRecord.expiresAt.getTime() - Date.now()) / 1000)
            : null,
          obtainmentTimestamp: tokenRecord.updatedAt.getTime(),
        },
        ["chat"]
      ),
      15000,
      "Chat addUserForToken timed out"
    );

    // 建立 Chat Client（先 quit 舊的，避免多條連線同時收訊息重複計數）
    if (this.chatClient) {
      try {
        this.chatClient.quit();
      } catch {
        // 舊 client 已斷線時 quit 可能 throw，忽略
      }
      this.chatClient = null;
      this.isConnected = false;
      // RT：重建 client 推進世代，舊 rejoin 迴圈中止、新 client 完整重加
      this.connectionGeneration += 1;
      this.reconnectInFlight = false;
      this.pendingJoins.clear();
    }
    this.chatClient = new ChatClient({
      authProvider,
      channels: [], // 初始為空，稍後動態加入
      logger: twurpleLoggerOptions("Twurple Chat"),
    }) as unknown as ChatClientInterface;

    this.setupEventHandlers();

    await this.chatClient.connect();
    this.isConnected = true;
    this.notInitializedWarned = false; // 重設警告 flag
    // 第 6 輪審查 DT：不記 displayName 明文，改記 hashLogId。
    logger.info(
      "Twurple Chat",
      `已連接至 Twitch Chat: streamer=${hashLogId(tokenRecord.streamerId)} (自動刷新)`
    );

    // disconnect() 會清掉 cleanup interval；背景重試後重新初始化時要重開，
    // 否則熱度追蹤的 Map 會無限增長。
    if (!this.cleanupInterval) {
      this.startCleanupInterval();
    }

    // 自動加入自己的頻道（即使未開台也能監聽）
    // 注意：必須使用英文 channelName (login)，而非中文 displayName
    const channelName = tokenRecord.streamer?.channels?.[0]?.channelName;
    if (channelName) {
      this.ownChannelName = channelName;
      await this.ensureOwnChannelJoined();
    }
  }

  // MD：協調器啟動重試成功後由 CLM 呼叫補做自動加入（啟動時 DB 故障
  // 會讓取鎖被拒、自己頻道被略過，之後無路徑補回）
  public async ensureOwnChannelJoined(): Promise<void> {
    const channelName = this.ownChannelName;
    if (!channelName || !this.isConnected) return;
    if (this.channels.has(channelName.toLowerCase().replace(/^#/, ""))) return;
    const distributed = process.env.ENABLE_DISTRIBUTED_MODE === "true";
    const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
    if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
      logger.info("Twurple Chat", "自己頻道取鎖失敗（其他實例持有或協調器未就緒），略過自動加入");
    } else if (!(await this.joinChannel(channelName)) && distributed && !wasHeld) {
      await distributedCoordinator.releaseChannel(channelName);
    }
  }

  // ... (保留 setupEventHandlers, joinChannel, leaveChannel methods)

  /**
   * 設定事件處理器
   */
  private setupEventHandlers(): void {
    if (!this.chatClient) return;
    // AM：handler 綁在 this 上，舊 client quit 後的事件不能覆蓋新 client
    // 狀態（onDisconnect 把 isConnected 設 false 等），每個 handler 先驗身分。
    const client = this.chatClient;
    // SE：綁定此 client 的 token。重建時 currentTokenId 先換新、舊 client
    // 稍後才 quit，舊 client 驗證失敗不可把新 token 標 invalid。
    const clientTokenId = this.currentTokenId;
    const isCurrent = () => client === this.chatClient;

    // 監聽一般訊息
    client.onMessage((channel: string, user: string, text: string, msg: TwitchChatMessage) => {
      if (!isCurrent()) return;
      this.handleMessage(channel, user, text, msg);
    });

    client.onAction?.((channel: string, user: string, text: string, msg: TwitchChatMessage) => {
      if (!isCurrent()) return;
      this.handleMessage(channel, user, text, msg);
    });

    // 監聯訂閱事件
    client.onSub(
      (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        this.handleSubscription(channel, user, subInfo, msg);
      }
    );

    // 監聽續訂事件
    client.onResub(
      (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        this.handleSubscription(channel, user, subInfo, msg);
      }
    );

    // 監聽贈送訂閱
    client.onSubGift(
      (
        channel: string,
        user: string,
        subInfo: TwitchGiftSubInfo,
        msg: TwitchChatMessage | null
      ) => {
        if (!isCurrent()) return;
        this.handleGiftSub(channel, user, subInfo, msg);
      }
    );

    // 監聽揪團 (Raid)
    client.onRaid(
      (channel: string, user: string, raidInfo: TwitchRaidInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        this.handleRaid(channel, user, raidInfo, msg);
      }
    );

    // 監聽斷線事件
    client.onDisconnect((manually: boolean, reason: Error | undefined) => {
      if (!isCurrent()) return;
      this.isConnected = false;
      this.connectionGeneration += 1;
      this.reconnectInFlight = false;
      if (!manually) {
        logger.warn("Twurple Chat", `已斷線：${reason}`);
      }
    });

    // 監聽重連事件
    client.onConnect(() => {
      if (!isCurrent()) return;
      this.isConnected = true;
      logger.info("Twurple Chat", "已連接/重連");
      void this.rejoinTrackedChannels();
    });

    // 監聽驗證失敗（第 3 輪審查 M5：`connect()` 在驗證完成前就回傳，IRC
    // 驗證失敗不會 reject，要靠這個事件；Twurple 自己也會用 backoff 重試，
    // handler 必須先 quit 停掉它，否則會和我方的重選 timer 打架）。
    if (typeof client.onAuthenticationFailure === "function") {
      client.onAuthenticationFailure((text: string, retryCount: number) => {
        if (!isCurrent() || clientTokenId !== this.currentTokenId) return;
        void this.handleAuthenticationFailure(text, retryCount, clientTokenId);
      });
    }

    // 第 6 輪審查 UR：取 token 時 validate 暫時性失敗（5xx/網路）會觸發
    // onTokenFetchFailure，ircv3 隨後 quit()（手動斷線、不自動重連），
    // onDisconnect 也不排重試，聊天監聽會停擺到有人登入或重啟。
    // 這不是 token 已死的證據，不標 INVALID；斷線後排背景重試重選。
    if (typeof client.onTokenFetchFailure === "function") {
      client.onTokenFetchFailure((error: Error) => {
        if (!isCurrent() || clientTokenId !== this.currentTokenId) return;
        logger.error("Twurple Chat", "取 Token 失敗，排背景重試", describeTwitchError(error));
        void (async () => {
          await this.disconnect();
          this.scheduleRetry();
        })();
      });
    }
  }

  /**
   * IRC 驗證失敗的處理（第 3 輪審查 M5）：把目前這筆 token 標 INVALID、
   * 停掉 Twurple 自己的重試迴圈、排背景重選。可能連續觸發多次，只處理第一次。
   */
  private async handleAuthenticationFailure(
    text: string,
    retryCount: number,
    expectedTokenId?: string | null
  ): Promise<void> {
    if (this.handlingAuthFailure) return;
    this.handlingAuthFailure = true;
    try {
      logger.error("Twurple Chat", `聊天驗證失敗（第 ${retryCount} 次）：${text}`);
      this.isConnected = false;
      const tokenId = expectedTokenId ?? this.currentTokenId;
      // SE：await 期間若已換 token，不可斷新 client / 標新 token
      if (tokenId !== this.currentTokenId) return;
      if (tokenId) {
        // TU：先嘗試 refresh，只有 refresh token 確定失效才標 INVALID（H2 原則）
        try {
          const row = await prisma.twitchToken.findUnique({
            where: { id: tokenId },
            select: { refreshToken: true },
          });
          if (row?.refreshToken) {
            await refreshAndPersistToken(tokenId, row.refreshToken);
          } else {
            await this.markTokenInvalid(tokenId);
          }
        } catch (refreshError) {
          if (isRefreshTokenInvalidError(refreshError)) {
            await this.markTokenInvalid(tokenId);
          } else {
            logger.warn(
              "Twurple Chat",
              "驗證失敗後 refresh 未定論，保留 token 待重試",
              refreshError
            );
          }
        }
      }
      // SM：await 期間可能已換新 token/client，不可斷新 client
      if (tokenId !== this.currentTokenId) return;
      await this.disconnect();
      this.scheduleRetry();
    } finally {
      this.handlingAuthFailure = false;
    }
  }

  private async rejoinTrackedChannels(): Promise<void> {
    if (!this.chatClient || this.reconnectInFlight || this.channels.size === 0) {
      return;
    }

    this.reconnectInFlight = true;
    const generation = this.connectionGeneration;

    try {
      const trackedChannels = Array.from(this.channels);

      for (const channelName of trackedChannels) {
        // IS：斷線後世代改變，舊迴圈中止（排隊 JOIN 已被 Twurple 清掉）
        if (generation !== this.connectionGeneration) return;
        // 第 6 輪審查 IG：迴圈進行中被 leave 的頻道不可加回去
        if (!this.channels.has(channelName)) continue;
        // MK：斷線期間健康檢查可能已放鎖，重連 rejoin 前須重新取鎖，
        // 取不到（其他實例接手）就移除不 join，避免無鎖重複監聽
        const distributed = process.env.ENABLE_DISTRIBUTED_MODE === "true";
        const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
        if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
          if (generation !== this.connectionGeneration) return; // MQ
          this.channels.delete(channelName);
          continue;
        }
        // MU：取鎖期間被 stopListening 移除，本次新取得的鎖要放掉
        if (distributed && !wasHeld && !this.channels.has(channelName)) {
          await distributedCoordinator.releaseChannel(channelName);
          continue;
        }
        try {
          await this.joinWithTimeout(channelName);
          if (generation !== this.connectionGeneration) return; // MQ：新世代接手
          // ML：join 期間健康檢查放鎖可能清掉集合，事後再確認持有，
          // 重新取不到就離開，避免無鎖監聽
          if (
            process.env.ENABLE_DISTRIBUTED_MODE === "true" &&
            this.channels.has(channelName) &&
            !distributedCoordinator.isHeld(channelName) &&
            !(await distributedCoordinator.tryAcquireChannel(channelName))
          ) {
            this.channels.delete(channelName);
            try {
              this.chatClient.part(channelName);
            } catch {
              /* ignore */
            }
            continue;
          }
          if (!this.channels.has(channelName)) {
            // IT：Twurple part() 回傳 void，不可 .catch
            try {
              this.chatClient.part(channelName);
            } catch {
              // PART 已同步送出，忽略
            }
            // MU：join 期間被 stop，本次新取得的鎖一併放掉
            if (distributed && !wasHeld) {
              await distributedCoordinator.releaseChannel(channelName);
            }
          }
        } catch (error) {
          // MQ：舊世代逾時不可刪新連線已加入的頻道/放鎖
          if (generation !== this.connectionGeneration) return;
          logger.warn("Twurple Chat", `重連後重新加入頻道失敗：${channelName}`, error);
          // MP：加入失敗要移除追蹤並放鎖，否則幽靈頻道續約擋其他實例，
          // CLM 也因 getStatus 看得到而不重加；下輪 requestListen 會補
          this.channels.delete(channelName);
          if (process.env.ENABLE_DISTRIBUTED_MODE === "true") {
            await distributedCoordinator.releaseChannel(channelName);
          }
        }
      }
    } finally {
      if (generation === this.connectionGeneration) {
        this.reconnectInFlight = false;
      }
    }
  }

  /** IS：join 包 15 秒逾時，排隊請求被清掉時不永久卡死 */
  private async joinWithTimeout(channelName: string): Promise<void> {
    if (!this.chatClient) throw new Error("chat client not initialized");
    // 第 6 輪審查 JF：entry 帶連線世代。斷線時 Twurple 清掉排隊 JOIN
    // 且 promise 永不結束，舊世代 entry 不可重用，否則該頻道永遠
    // 加入不了（只能重啟）。
    let entry = this.pendingJoins.get(channelName);
    if (!entry || entry.generation !== this.connectionGeneration) {
      const promise = this.chatClient.join(channelName);
      entry = { promise, generation: this.connectionGeneration, waiters: 0, claimed: false };
      this.pendingJoins.set(channelName, entry);
      const clear = (): void => {
        if (this.pendingJoins.get(channelName) === entry) {
          this.pendingJoins.delete(channelName);
        }
      };
      void promise.then(clear, clear);
    }
    const joinPromise = entry.promise;
    // 第 6 輪審查 JK：共用 entry 的呼叫者計數，PART 只在無人等待時送
    entry.waiters += 1;
    try {
      await withTimeout(joinPromise, 15_000, `join ${channelName} timed out`);
      entry.claimed = true;
      entry.waiters -= 1;
    } catch (error) {
      entry.waiters -= 1;
      // JA/JD/JF：逾時後排隊中的 JOIN 重連後仍會送出成功；晚到成功
      // 且頻道未被追蹤、也沒有更新的 join entry 時才 PART（clear 先
      // 執行刪 entry，所以 entry 不存在也算沒有更新的 join）
      void joinPromise.then(
        () => {
          // JK：延到下一個 macrotask 再判斷，讓共用 entry 的成功呼叫者
          // 先完成 channels.add / claimed，避免 PART 誤踢
          setImmediate(() => {
            const current = this.pendingJoins.get(channelName);
            if (
              !this.channels.has(channelName) &&
              !entry.claimed &&
              entry.waiters === 0 &&
              (!current || current === entry)
            ) {
              try {
                this.chatClient?.part(channelName);
              } catch {
                // PART 已同步送出，忽略
              }
            }
          });
        },
        (): void => undefined
      );
      throw error;
    }
  }

  /**
   * 加入頻道
   */
  public async joinChannel(channel: string, retryCount = 0): Promise<boolean> {
    if (!this.chatClient) {
      if (!this.notInitializedWarned) {
        logger.warn("Twurple Chat", "聊天客戶端尚未初始化，請先登入 Twitch。");
        this.notInitializedWarned = true;
      }
      return false;
    }

    const channelName = channel.toLowerCase().replace(/^#/, "");
    const MAX_RETRIES = 2; // 最多重試 2 次
    const RETRY_DELAY = 2000; // 重試延遲 2 秒

    try {
      if (!this.channels.has(channelName)) {
        await this.joinWithTimeout(channelName);
        this.channels.add(channelName);
        if (retryCount > 0) {
          logger.info("Twurple Chat", `重試 ${retryCount} 次後成功加入頻道：${channelName}`);
        }
        return true;
      }
      return true;
    } catch (error) {
      // IRC 連線超時：嘗試重試
      if (error instanceof Error && error.message.includes("Did not receive a reply")) {
        if (retryCount < MAX_RETRIES) {
          logger.debug(
            "Twurple Chat",
            `加入頻道逾時：${channelName}，將於 ${RETRY_DELAY}ms 後重試（第 ${retryCount + 1}/${MAX_RETRIES} 次）`
          );
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
          return this.joinChannel(channel, retryCount + 1);
        } else {
          logger.warn(
            "Twurple Chat",
            `加入頻道失敗：${channelName}，重試 ${MAX_RETRIES} 次後仍發生 IRC 逾時`
          );
        }
      } else {
        logger.error("Twurple Chat", `加入頻道失敗：${channelName}`, error);
      }

      return false;
    }
  }

  /**
   * 離開頻道
   */
  public async leaveChannel(channel: string): Promise<void> {
    if (!this.chatClient) return;

    const channelName = channel.toLowerCase().replace(/^#/, "");

    try {
      if (this.channels.has(channelName)) {
        // 第 6 輪審查 IG：先刪再 part，part 失敗也不放回，
        // 避免重連迴圈把已離開的頻道 join 回來
        this.channels.delete(channelName);
        this.chatClient.part(channelName);
      }
    } catch (error) {
      logger.error("Twurple Chat", `離開頻道失敗：${channelName}`, error);
    }
  }

  /**
   * 處理一般訊息
   */
  private handleMessage(channel: string, user: string, text: string, msg: TwitchChatMessage): void {
    const channelName = channel.replace(/^#/, "");

    try {
      // 1. 轉換訊息格式
      const parsedMessage = {
        viewerId: msg.userInfo.userId,
        username: user,
        displayName: msg.userInfo.displayName,
        messageText: text,
        messageType: msg.bits && msg.bits > 0 ? "CHEER" : "CHAT",
        timestamp: msg.date,
        badges: this.extractBadges(msg),
        bitsAmount: msg.bits || null,
        emotesUsed: this.extractEmotes(msg),
        twitchMessageId: msg.id,
      };

      // 2. 儲存訊息
      viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // 3. 檢測熱度 (Heat Check) - now async, fire and forget
      this.checkChatHeat(channelName, text).catch((err) =>
        logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err)
      );
    } catch (err) {
      logger.error("Twurple Chat", "處理聊天室訊息失敗", err);
    }
  }

  /**
   * 檢測聊天室熱度
   * P1 Optimization: Now uses room-based broadcasting with channelId
   */
  // 第 6 輪審查 CX：訊息內容不再進入熱度推播（僅計數），保留參數以維持呼叫端簽章
  private async checkChatHeat(channelName: string, _text: string): Promise<void> {
    const now = Date.now();

    // 獲取該頻道的訊息時間戳
    const timestamps = this.messageTimestamps.get(channelName) || [];
    if (!this.messageTimestamps.has(channelName)) {
      this.messageTimestamps.set(channelName, timestamps);
      this.heatWindowStartIndex.set(channelName, 0);
    }

    // 加入當前訊息時間
    timestamps.push(now);

    // P0 Memory Safety: 限制數組大小，避免高流量頻道記憶體洩漏
    if (timestamps.length > MAX_TIMESTAMPS_PER_CHANNEL) {
      const overflowCount = timestamps.length - MAX_TIMESTAMPS_PER_CHANNEL;
      if (overflowCount > 0) {
        const currentStartIndex = this.heatWindowStartIndex.get(channelName) || 0;
        const nextStartIndex = Math.max(0, currentStartIndex - overflowCount);
        timestamps.splice(0, overflowCount);
        this.heatWindowStartIndex.set(channelName, nextStartIndex);
      }
    }

    // 移動視窗起點（避免每則訊息都 findIndex + splice）
    const validStart = now - HEAT_WINDOW_MS;
    let startIndex = this.heatWindowStartIndex.get(channelName) || 0;

    while (startIndex < timestamps.length && timestamps[startIndex] < validStart) {
      startIndex += 1;
    }

    // 定期壓縮陣列，避免頭部已過期資料長期佔用記憶體
    if (startIndex > 0 && (startIndex >= 128 || startIndex > timestamps.length / 2)) {
      timestamps.splice(0, startIndex);
      startIndex = 0;
    }

    this.heatWindowStartIndex.set(channelName, startIndex);
    const windowCount = timestamps.length - startIndex;

    // 檢查是否超過閾值
    if (windowCount >= HEAT_THRESHOLD_MSG) {
      const lastAlert = this.lastHeatAlert.get(channelName) || 0;

      // 檢查是否在冷卻時間內
      if (now - lastAlert > HEAT_COOLDOWN_MS) {
        // 第 6 輪審查 KV：冷卻在 await 前先設，同波訊息不會各自查詢/
        // 重複推播；查無頻道或 DB 錯誤時冷卻仍生效，屬刻意節流。
        this.lastHeatAlert.set(channelName, now);
        // Get channelId for room-based broadcasting
        const channelId = await this.getChannelId(channelName);
        if (!channelId) {
          logger.debug("Chat Heat", `略過聊天室熱度提醒：找不到頻道 ${channelName}`);
          return;
        }

        // 觸發熱度警報！
        logger.debug(
          "Chat Heat",
          `🔥 頻道 ${channelName} 聊天熱度正在升高！（5 秒內 ${windowCount} 則訊息）`
        );

        // 第 6 輪審查 CX：不再附帶第三方聊天者訊息片段（避免繞過同意/暫停廣播給整個房間）
        webSocketGateway.broadcastChatHeat({
          channelId,
          channelName,
          heatLevel: windowCount,
        });
      }
    }
  }

  /**
   * 處理訂閱事件
   */
  private handleSubscription(
    channel: string,
    user: string,
    subInfo: TwitchSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    const channelName = channel.replace(/^#/, "");

    try {
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: subInfo.displayName || user,
        messageText: subInfo.message || "",
        messageType: "SUBSCRIPTION",
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // 訂閱也算熱度 - now async, fire and forget
      this.checkChatHeat(channelName, "New Subscription!").catch((err) =>
        logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err)
      );
    } catch (err) {
      logger.error("Twurple Chat", "處理訂閱事件失敗", err);
    }
  }

  // ... (保留 handleGiftSub, extractBadges, extractEmotes, getStatus, disconnect)

  /**
   * 處理贈送訂閱
   */
  private handleGiftSub(
    channel: string,
    user: string,
    subInfo: TwitchGiftSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    const channelName = channel.replace(/^#/, "");

    try {
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: subInfo.gifterDisplayName || user,
        // 第 6 輪審查 DT：受贈者不是此筆記錄的主體，不把其 displayName 存進贈送者的
        // messageText（受贈者刪帳也清不到）；改固定字串。
        messageText: "Gifted sub",
        messageType: "GIFT_SUBSCRIPTION",
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // Gift sub 也算熱度 - now async, fire and forget
      this.checkChatHeat(channelName, "Gift Sub!").catch((err) =>
        logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err)
      );
    } catch (err) {
      logger.error("Twurple Chat", "處理贈送訂閱事件失敗", err);
    }
  }

  /**
   * 處理揪團 (Raid)
   * P1 Optimization: Now uses room-based broadcasting with channelId
   */
  private async handleRaid(
    channel: string,
    user: string,
    raidInfo: TwitchRaidInfo,
    msg: TwitchChatMessage | null
  ): Promise<void> {
    const channelName = channel.replace(/^#/, "");

    try {
      const viewerCount = raidInfo.viewerCount;
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: raidInfo.displayName || user,
        messageText: `Raid with ${viewerCount} viewers`,
        messageType: "RAID",
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // Get channelId for room-based broadcasting
      const channelId = await this.getChannelId(channelName);
      if (channelId) {
        // 強制推播 Raid 事件 (room-based)
        webSocketGateway.broadcastRaid({
          channelId,
          channelName,
          raider: raidInfo.displayName || user,
          viewers: viewerCount,
        });
      }

      await this.checkChatHeat(channelName, `Raid from ${user}`);
    } catch (err) {
      logger.error("Twurple Chat", "處理 Raid 事件失敗", err);
    }
  }

  /**
   * 提取徽章資訊
   */
  private extractBadges(msg: TwitchChatMessage): Record<string, string> | null {
    try {
      const badges: Record<string, string> = {};
      const badgeInfo = msg.userInfo.badges;

      if (badgeInfo) {
        badgeInfo.forEach((version: string, badge: string) => {
          badges[badge] = version;
        });
      }

      return Object.keys(badges).length > 0 ? badges : null;
    } catch {
      return null;
    }
  }

  /**
   * 提取表情符號資訊
   */
  private extractEmotes(msg: TwitchChatMessage): string[] | null {
    try {
      const emotes = msg.emoteOffsets;
      if (!emotes || emotes.size === 0) return null;

      const emoteIds: string[] = [];
      emotes.forEach((offsets: string[], emoteId: string) => {
        // 第 6 輪審查 UO：emoteOffsets 是「表情 ID → 出現位置陣列」，
        // 每種只 push 一次會把 Kappa Kappa Kappa 計成 1（下游以
        // emotes.length 當 emoteCount）。每個位置 push 一次；位置陣列
        // 異常為空/非陣列時退回計 1，保留舊行為。
        const occurrences = Array.isArray(offsets) && offsets.length > 0 ? offsets.length : 1;
        for (let i = 0; i < occurrences; i++) {
          emoteIds.push(emoteId);
        }
      });

      return emoteIds.length > 0 ? emoteIds : null;
    } catch {
      return null;
    }
  }

  /**
   * 獲取服務狀態
   */
  public getStatus() {
    return {
      connected: this.isConnected,
      channels: Array.from(this.channels),
      channelCount: this.channels.size,
    };
  }

  /**
   * 第 6 輪審查 CN：聊天監聽是否處於不可用狀態（已初始化過、目前不在初始化中、
   * 卻沒有連線）。涵蓋未設 TWITCH_CHAT_BOT_STREAMER_ID、找不到 token、缺 client
   * 憑證、連線失敗與執行中斷線。尚未初始化（啟動中）不算，避免剛啟動就誤報。
   */
  public isUnavailable(): boolean {
    return this.initAttempted && !this.initializing && !this.isConnected;
  }

  /**
   * 斷開連接
   */
  public async disconnect(): Promise<void> {
    // 第 3 輪審查 M5：清掉背景重試 timer（否則 disconnect 後還會自己重連）。
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.currentTokenId = null;

    // P1 Memory: Clear cleanup interval
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    if (this.chatClient) {
      // UM：比照重建路徑先把 chatClient 設 null 並推進世代。只 quit 不清的話，
      // joinChannel 的 !chatClient 守衛擋不到，之後每次 auto-join 都對已 quit
      // 的 client 呼叫 join（Twurple 內部 rate limiter 已釋放，必 throw），
      // 每頻道每輪各記一筆 ERROR 洗版，直到 bot 重新登入。
      const client = this.chatClient;
      this.chatClient = null;
      this.isConnected = false;
      this.connectionGeneration += 1;
      this.reconnectInFlight = false;
      this.pendingJoins.clear();
      this.channels.clear();
      // P1 Memory: Clear heat tracking Maps on disconnect
      this.messageTimestamps.clear();
      this.heatWindowStartIndex.clear();
      this.lastHeatAlert.clear();
      this.channelIdCache.clear();
      this.channelIdNegativeCache.clear();
      this.channelIdInFlight.clear();
      try {
        client.quit();
      } catch {
        // 舊 client 已斷線時 quit 可能 throw，忽略
      }
      logger.info("Twurple Chat", "手動斷線");
    }
  }
}

// 單例模式
export const twurpleChatService = new TwurpleChatService();
