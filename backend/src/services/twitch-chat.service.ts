/**
 * Twurple Chat Service
 *
 * 使用 @twurple/chat 提供 Twitch 聊天監聽功能：
 * - 連接到頻道聊天室
 * - 監聯訊息事件
 * - 處理訂閱、Cheer 等互動事件
 */

import { logger, twurpleLoggerOptions } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { hashLogId } from "../utils/log-hash";
import { TimeoutError, withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { viewerMessageRepository } from "../services/viewer-message.repository";
import { prisma } from "../db/prisma";
import { decryptToken } from "../utils/crypto.utils";
import { TokenStatus } from "./token-validation.service";
import { isRefreshTokenInvalidError, refreshAndPersistToken } from "./token-refresh";
import { markTokenInvalidIfCurrent, type TokenWriteOutcome } from "./token-persistence";
import { pickActiveStreamerToken } from "./twitch-token-picker";
import type {
  ChatClientInterface,
  TwitchChatMessage,
  TwitchSubInfo,
  TwitchGiftSubInfo,
  TwitchRaidInfo,
} from "../types/twurple-chat.types";
import { importTwurpleChat } from "../utils/esm-import";
import { createRefreshingAuthProvider } from "./twitch-auth-provider";
import { describeTwitchError, isAuthError } from "../utils/twitch-auth-error";

// ========== 服務實作 ==========

import { webSocketGateway } from "./websocket.gateway";
import { distributedCoordinator } from "./distributed-coordinator";
import { MessageType } from "../types/db-values";

// ========== 熱度追蹤設定 ==========
const HEAT_WINDOW_MS = 5000; // 5秒視窗
const HEAT_THRESHOLD_MSG = 50; // 5秒內超過50則訊息視為有熱度
const HEAT_COOLDOWN_MS = 30000; // 冷卻時間 30秒
const HEAT_CLEANUP_INTERVAL_MS = 30000; // 每 30 秒清理一次過期熱度資料
const HEAT_STALE_THRESHOLD_MS = 30000; // 超過 30 秒沒活動即視為過期

// P1 Fix: channelIdCache 大小限制（避免無限增長）
const MAX_CHANNEL_ID_CACHE_SIZE = 500;

// P0 Memory Safety: 時間戳數組最大長度限制（避免高流量頻道記憶體洩漏）
const MAX_TIMESTAMPS_PER_CHANNEL = 1000;

// 背景重試間隔。初始化失敗（無可用 token、auth 失敗、
// 最後一次重試也失敗）後 5 分鐘再試一次，讓主播重新登入後不用重啟就能恢復。
const CHAT_RETRY_DELAY_MS = 5 * 60 * 1000;

// XS：initialize 的 timeout 類錯誤判定抽為模組層純函式。
// withTimeout 丟 TimeoutError（訊息 "timed out" 不含
// "timeout"），以型別判斷才走退避重試而非等 5 分鐘背景重試
function isRetryableInitError(error: unknown): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return (
    error instanceof TimeoutError ||
    errorMessage.includes("timeout") ||
    errorMessage.includes("ETIMEDOUT") ||
    errorMessage.includes("ECONNRESET") ||
    errorMessage.includes("Connect Timeout") ||
    errorMessage.includes("UND_ERR")
  );
}

export class TwurpleChatService {
  private chatClient: ChatClientInterface | null = null;
  private channels: Set<string> = new Set();
  private isConnected = false;
  private ownChannelName: string | null = null; // 協調器重試成功後補加入用
  private notInitializedWarned = false; // 避免重複警告
  private reconnectInFlight = false;
  // 連線世代。斷線時 Twurple 清掉排隊中的 JOIN 且
  // promise 永不結束，rejoin 迴圈靠世代中止、join 靠逾時脫困。
  private connectionGeneration = 0;
  // 同頻道 in-flight join 共用同一 promise，
  // 避免逾時晚到 PART 把後來 join 追蹤中的頻道踢掉
  private pendingJoins: Map<
    string,
    { promise: Promise<void>; generation: number; waiters: number; claimed: boolean }
  > = new Map();
  // 是否已跑過 initialize（供 /api/health 判斷聊天監聽停用/失敗）。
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
  // 查無頻道的負快取（channelName -> 到期 epoch ms）與
  // in-flight 查詢合併。bot 殘留在 DB 已無 Channel 列的聊天室時，熱度
  // 路徑每則訊息都打一次 findFirst；負快取 60 秒 + 合併同時查詢擋下。
  private channelIdNegativeCache: Map<string, number> = new Map();
  private channelIdInFlight: Map<string, Promise<string | null>> = new Map();
  // 初始化失敗後的背景重試 timer（disconnect 時清除）。
  private retryTimer: NodeJS.Timeout | null = null;
  // 防止 initialize 重入（timer 觸發時若還在初始化就跳過）。
  private initializing = false;
  // ZE：initializing 起始時刻，供 isUnavailable 判定卡住——
  // 登入先觸發 initialize 並卡住時，server 那次呼叫因
  // initializing 直接返回、twitch 看門狗被解除，health 全綠。
  private initializingSince = 0;
  // 目前聊天 bot 用的 token id（auth 失敗時標記用）。
  private currentTokenId: string | null = null;
  // onAuthenticationFailure 可能連續觸發多次，只處理第一次。
  private handlingAuthFailure = false;
  // ABW：addUserForToken 逾時（withTimeout 不取消底層，第一次
  // 請求可能已輪替 refresh 且晚到成功 onRefresh 落庫）的歧義
  // 記錄。實例層跨 initialize 存活（登入後 30 秒的 initialize
  // 可能早於 5 分鐘背景重試，區域集合會被清空誤標）；disconnect
  // 不清——晚到回應不因斷線消失。CHAT_RETRY_DELAY_MS 內同 token
  // 的 auth 錯誤不當失效證據（比照 ABS），期滿後單純 auth 照標。
  private lastAmbiguousInit: { tokenId: string; at: number } | null = null;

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

    // 清掉到期的負快取，避免陌生頻道名累積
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

    // 負快取未到期直接回 null，不打 DB
    const negativeExpiresAt = this.channelIdNegativeCache.get(normalizedName);
    if (negativeExpiresAt !== undefined && negativeExpiresAt > Date.now()) {
      return null;
    }

    // 同頻道同時查詢合併成一次
    const inFlight = this.channelIdInFlight.get(normalizedName);
    if (inFlight) {
      return inFlight;
    }

    const query = (async (): Promise<string | null> => {
      try {
        const channel = await prisma.channel.findFirst({
          where: { channelName: normalizedName },
          orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // 同名舊頻道不可搶先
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
      // in-flight 必須清除，失敗結果不能被後來者共用
      this.channelIdInFlight.delete(normalizedName);
    }
  }

  // ... (省略 initialize 等方法，保持不變)

  // ... (保留 initialize method)

  // XS：initialize 抽出。查詢失敗照原樣往外拋（不加 catch）。
  // YZ：唯讀查詢包 30 秒逾時——語句執行中卡死（無
  // statement_timeout）時 initializing 永遠 true、重登入與背景
  // 重試全空轉。逾時比照既有 DB 錯誤往外拋（此路徑不排重試、
  // 沿用舊連線不 quit；initializing 由 initialize 的 finally 清）。
  private async isTokenActive(tokenId: string): Promise<boolean> {
    const current = await withTimeout(
      prisma.twitchToken.findUnique({
        where: { id: tokenId },
        select: { status: true },
      }),
      API_TIMEOUT_MS.LONG,
      "isTokenActive timed out"
    );
    return current?.status === TokenStatus.ACTIVE;
  }

  // XS：initialize 抽出。未設定 bot 擁有者且非 dev 便利模式時回 null
  // 表示停用聊天監聽（warn 已在此印出）；dev 模式 botStreamerId 可為 null，
  // 呼叫端必須以回傳值是否為 null 判斷、不可看 botStreamerId。
  private resolveBotConfig(): { botStreamerId: string | null; devAllowAnyOwner: boolean } | null {
    // YF：改走 env-schema（STREAMER_ID 已 trim、DEV 開關寬鬆布林）；
    // 每次 initialize 讀取的時機不變，NODE_ENV 檢查留在此處。
    const botStreamerId = readEnv("TWITCH_CHAT_BOT_STREAMER_ID") ?? null;
    const devAllowAnyOwner =
      process.env.NODE_ENV !== "production" && readEnv("TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN");
    if (!botStreamerId) {
      if (!devAllowAnyOwner) {
        logger.warn(
          "Twurple Chat",
          "未設定 TWITCH_CHAT_BOT_STREAMER_ID，聊天室監聽已停用（不會借用任何登入使用者的 token）。"
        );
        return null;
      }
      logger.warn(
        "Twurple Chat",
        "TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true：開發模式下改用任一登入者的 token 連聊天室，" +
          "請勿對含真實使用者的資料庫開啟。"
      );
    }
    return { botStreamerId, devAllowAnyOwner };
  }

  /**
   * 初始化並連接到 Twitch 聊天（帶重試機制）
   * auth 失敗的 token 標 INVALID 後換下一筆再試；沒有可用
   * token 或最後一次重試也失敗時，排 5 分鐘後的背景重試（主播重新登入後
   * 不用重啟就能恢復）。timeout 類錯誤維持原本的退避重試（同一筆 token）。
   * @param maxRetries timeout 類錯誤的最大重試次數
   * @param retryDelayMs timeout 類錯誤的重試延遲（毫秒）
   */
  public async initialize(maxRetries = 3, retryDelayMs = 5000): Promise<void> {
    if (this.initializing) return;
    // 先設旗標再 await 檢查，否則兩個 initialize 同時
    // 進來都會通過防重入、交錯 quit 對方的 client。
    this.initializing = true;
    this.initializingSince = Date.now();
    this.initAttempted = true;
    try {
      // 已連線且目前 token 列仍存在且 active 就不要重建。
      // 每次登入都呼叫 initialize，舊寫法每次多開一條 IRC 連線、舊的不關，
      // 訊息被多條連線重複計數。token 列被重新登入 deleteMany 換掉時，
      // currentTokenId 指向不存在的列，必須重建。
      if (
        this.isConnected &&
        this.chatClient &&
        this.currentTokenId &&
        (await this.isTokenActive(this.currentTokenId))
      ) {
        return;
      }
      // 統一登入下每位登入者的 token 都是 ownerType "streamer"，
      // 未指定 bot 擁有者時舊寫法會任挑一位使用者的 token 連 IRC 並加入最多 80 個頻道
      // （冒用身分、未揭露）。現在必須設 TWITCH_CHAT_BOT_STREAMER_ID；未設定時停用聊天監聽。
      // 非 production 可用 TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true 顯式開啟舊的便利行為
      //（僅限本機開發資料庫，勿對含真實使用者的資料庫開啟）。env 不會在執行中改變，不排重試。
      const botConfig = this.resolveBotConfig();
      if (botConfig === null) {
        return;
      }
      const { botStreamerId, devAllowAnyOwner } = botConfig;

      const triedTokenIds: string[] = [];
      // AAR：auth 失敗標記 superseded（別路徑已換新 pair）時同一 id
      // 允許再選一次拿新 pair，否則 triedTokenIds 排除後要等 5 分鐘
      // 背景重試；只放行一次防並行刷新下無限迴圈。
      const supersededReselectIds = new Set<string>();
      let timeoutAttempts = 0;

      while (true) {
        let tokenRecord: Awaited<ReturnType<typeof pickActiveStreamerToken>>;
        try {
          // YZ：唯讀查詢包 30 秒逾時——語句執行中卡死時
          // initializing 永遠 true、unified initialize 與 auto-join
          // 排程全擋住。逾時走下方既有 catch：記 log、排 5 分鐘
          // 背景重試，initializing 由 finally 清。
          tokenRecord = await withTimeout(
            pickActiveStreamerToken({
              streamerId: botStreamerId,
              excludeIds: triedTokenIds,
              devAllowAnyOwner,
            }),
            API_TIMEOUT_MS.LONG,
            "pickActiveStreamerToken timed out"
          );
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
          // ABW：逾時歧義期間的 auth 錯誤可能是自己第一次請求
          // 輪替掉舊 refresh 的結果（列上仍舊值，AAR 守衛擋不住），
          // 不標 INVALID、走既有退避重試；下一圈 pick 重讀列，
          // 晚到 onRefresh 已落庫就拿到新 pair。auth 錯誤不刷新
          // 歧義時刻，否則永不收斂。
          const ambiguousAuth = this.isAmbiguousAuthFailure(tokenRecord.id, error);
          if (isAuthError(error) && !ambiguousAuth) {
            // auth 失敗的 token 標 INVALID，下次不再先挑到它；換下一筆再試。
            const outcome = await this.markTokenInvalid(
              tokenRecord.id,
              new Set([decryptToken(tokenRecord.refreshToken as string)])
            );
            if (outcome === "superseded" && !supersededReselectIds.has(tokenRecord.id)) {
              supersededReselectIds.add(tokenRecord.id);
              continue;
            }
            triedTokenIds.push(tokenRecord.id);
            continue;
          }

          if (
            await this.handleInitFailureTail(
              tokenRecord.id,
              error,
              ambiguousAuth,
              timeoutAttempts,
              maxRetries,
              retryDelayMs
            )
          ) {
            timeoutAttempts += 1;
            continue;
          }
          return;
        }
      }
    } finally {
      this.initializing = false;
    }
  }

  // ABW：initialize catch 尾段抽出（complexity 上限）。回 true
  // 表示已退避等待、呼叫端 continue 重選；false 表示已收尾
  // （排背景重試），呼叫端 return。timeoutAttempts 由呼叫端遞增。
  private async handleInitFailureTail(
    tokenId: string,
    error: unknown,
    ambiguousAuth: boolean,
    timeoutAttempts: number,
    maxRetries: number,
    retryDelayMs: number
  ): Promise<boolean> {
    this.noteInitTimeout(tokenId, error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isRetryable = ambiguousAuth || isRetryableInitError(error);

    if (isRetryable && timeoutAttempts < maxRetries - 1) {
      const attempt = timeoutAttempts + 1;
      const delay = retryDelayMs * attempt; // 指數退避：5s, 10s
      // ABW：歧義 auth 的 message 可能帶 refresh 明文，不印
      logger.warn(
        "Twurple Chat",
        ambiguousAuth
          ? `初始化失敗 (歧義 auth)，重試 ${attempt}/${maxRetries}，等待 ${delay / 1000}s`
          : `初始化失敗 (${errorMessage.substring(0, 50)}...)，重試 ${attempt}/${maxRetries}，等待 ${delay / 1000}s`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      return true;
    }

    // 最後一次嘗試失敗或非可重試錯誤：排背景重試，不再無限期停擺。
    // ZN：不設 isConnected=false——addUserForToken 等換 client
    // 前的失敗時舊 client 仍連著，假紅會讓健康檢查放掉所有
    // 分散式鎖卻仍在監聽；真的換了 client 時重建路徑已設
    // false，斷線由 onDisconnect 設。currentTokenId 同理
    // 只在換上新 client 時才換（見 initializeInternal），
    // 否則重試會被「已連線且新 token active」守衛擋下永不重建。
    // ABW：歧義 auth 的原始 Error 可能帶 token 端點 URL
    // （refresh 明文），收尾只記分類（比照 DK）。
    logger.error(
      "Twurple Chat",
      "連接 Twitch Chat 失敗",
      ambiguousAuth ? describeTwitchError(error) : error
    );
    this.scheduleRetry();
    return false;
  }

  // ABW：只有 TimeoutError 算歧義——initializeInternal 唯一丟
  // 它的是 addUserForToken 的 withTimeout，底層未取消可能晚到
  // 成功；Connect Timeout/ECONNRESET 等已結束（連線階段未送達
  // 或 pair 已輪替遺失即真失效），其後 auth 照標 INVALID。
  private noteInitTimeout(tokenId: string, error: unknown): void {
    if (error instanceof TimeoutError) {
      this.lastAmbiguousInit = { tokenId, at: Date.now() };
    }
  }

  private isAmbiguousAuthFailure(tokenId: string, error: unknown): boolean {
    const ambiguous = this.lastAmbiguousInit;
    if (!isAuthError(error) || !ambiguous || ambiguous.tokenId !== tokenId) {
      return false;
    }
    if (Date.now() - ambiguous.at >= CHAT_RETRY_DELAY_MS) {
      return false;
    }
    logger.warn(
      "Twurple Chat",
      `Token ${tokenId} 逾時歧義期間 auth 失敗，不標 INVALID 待晚到刷新落庫`,
      describeTwitchError(error)
    );
    return true;
  }

  /**
   * 排背景重試（5）。只排一個；`unref` 避免擋住行程退出；
   * `disconnect` 時清除。
   */
  private scheduleRetry(delayMs = CHAT_RETRY_DELAY_MS): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      // XY：initialize 仍可能在內部 try 外拋錯（如 isTokenActive DB 錯誤），
      // 補 catch 避免 unhandledRejection 只剩 log 無脈絡
      void this.initialize().catch((err) =>
        logger.error("Twurple Chat", "背景重試初始化失敗", err)
      );
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /**
   * 把一筆 token 標成 INVALID（5）。只改 status，不動
   * failureCount（那是驗證排程的計數）。
   */
  private async markTokenInvalid(
    tokenId: string,
    knownRefreshTokens: ReadonlySet<string | null>
  ): Promise<TokenWriteOutcome | "error"> {
    try {
      // ZE：寫入包 30 秒逾時——auth 失敗換 token 迴圈 await
      // 這裡，卡住擋 initialize 且 initializing 不清；逾時走
      // 既有 catch 只 log（本輪 triedTokenIds 已排除該 token，
      // 下輪可能再挑到、再標）。AAR：世代守衛寫入，逾時後晚到
      // 的寫入也只在列上 refresh 仍是已知值且非 REVOKED 時生效，
      // 不蓋別路徑新 pair/手動狀態；重新登入刪舊列建新 id，
      // 晚到打不到新 token。列消失 outcome=missing 不再 P2025。
      const outcome = await withTimeout(
        markTokenInvalidIfCurrent(tokenId, knownRefreshTokens),
        API_TIMEOUT_MS.LONG,
        "markTokenInvalid timed out"
      );
      if (outcome === "applied") {
        logger.warn("Twurple Chat", `Token ${tokenId} 已標記為 invalid`);
      } else {
        logger.warn(
          "Twurple Chat",
          `Token ${tokenId} 未標記 invalid（${outcome}，列已消失/被撤銷/已被別路徑刷新）`
        );
      }
      return outcome;
    } catch (error) {
      logger.error("Twurple Chat", `標記 token ${tokenId} 為 invalid 失敗`, error);
      return "error";
    }
  }

  /**
   * 內部初始化邏輯（不帶重試）
   */
  private async initializeInternal(
    tokenRecord: NonNullable<Awaited<ReturnType<typeof pickActiveStreamerToken>>>
  ): Promise<void> {
    const { ChatClient } = await importTwurpleChat();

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
    // 第 6 輪審查 VT：呼叫端與 pickActiveStreamerToken 都已保證 refreshToken
    // 非 null，跨函式後 TS 看不到；明確 throw（非 auth 錯誤，走背景重試），
    // 不可用空字串代替，否則 Twurple 會把 token 標成 INVALID
    if (!tokenRecord.refreshToken) {
      throw new Error("聊天 bot token 缺少 refresh token");
    }
    const accessToken = decryptToken(tokenRecord.accessToken);
    const refreshToken = decryptToken(tokenRecord.refreshToken);

    // WI（QUA-4）：onRefresh 落庫統一走工廠（欄位見 token-persistence）
    // 刷新失敗回調經工廠註冊（AAR 附世代集合）：之前 provider
    // 沒有註冊這個，刷新失敗時只會靜默斷線、DB 狀態不更新。
    const authProvider = await createRefreshingAuthProvider({
      clientId,
      clientSecret,
      tokenId: tokenRecord.id,
      owner: { streamerId: tokenRecord.streamerId, viewerId: tokenRecord.viewerId },
      logTag: "Twurple Chat",
      initialRefreshToken: refreshToken,
      onRefreshFailure: (error, knownRefreshTokens) =>
        this.handleRefreshFailure(tokenRecord.id, error, knownRefreshTokens),
    });

    // 添加使用者的 Token（這是可能超時的步驟）
    // 包 15s 逾時，半開連線不卡 initializing
    // 與啟動流程約 300 秒；逾時訊息含 timeout 走既有退避重試。
    // XY：expiresIn 為「剩餘秒數」，obtainmentTimestamp 必須配現在時刻，
    // Twurple 以 obtainment+expiresIn 推到期；配 updatedAt 會提早
    // (now-updatedAt) 到期、甚至誤判過期觸發立即 refresh（比照 helix）。
    const now = Date.now();
    await withTimeout(
      authProvider.addUserForToken(
        {
          accessToken,
          refreshToken,
          expiresIn: tokenRecord.expiresAt
            ? Math.floor((tokenRecord.expiresAt.getTime() - now) / 1000)
            : null,
          obtainmentTimestamp: now,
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
      // 重建 client 推進世代，舊 rejoin 迴圈中止、新 client 完整重加
      this.connectionGeneration += 1;
      this.reconnectInFlight = false;
      this.pendingJoins.clear();
    }
    this.chatClient = new ChatClient({
      authProvider,
      channels: [], // 初始為空，稍後動態加入
      logger: twurpleLoggerOptions("Twurple Chat"),
    }) as unknown as ChatClientInterface;
    // ZN：換上新 client 才換 currentTokenId（setupEventHandlers
    // 以它綁定 handler 身分）；換 client 前失敗時舊 token/client
    // 仍是現行狀態，重試不會被已連線守衛誤擋。
    this.currentTokenId = tokenRecord.id;
    // 自動加入自己的頻道（即使未開台也能監聽），驗證成功後由
    // onAuthenticationSuccess 補做；無頻道時清掉舊值，避免換
    // token 後加入舊頻道。channelName 為英文 login，非 displayName。
    this.ownChannelName = tokenRecord.streamer?.channels?.[0]?.channelName ?? null;

    this.setupEventHandlers();

    // ZN：Twurple connect() 是同步 void，只啟動連線；IRC 驗證
    // 完成前不可宣稱已連線（原介面誤寫 Promise<void>、await 後
    // 立刻 isConnected=true 造成 health 假綠與提早 join）。
    // isConnected 只由 onAuthenticationSuccess 設 true。
    this.chatClient.connect();
    this.notInitializedWarned = false; // 重設警告 flag
    // 不記 displayName 明文，改記 hashLogId。
    logger.info(
      "Twurple Chat",
      `正在連接 Twitch Chat: streamer=${hashLogId(tokenRecord.streamerId)} (自動刷新)`
    );

    // disconnect 會清掉 cleanup interval；背景重試後重新初始化時要重開，
    // 否則熱度追蹤的 Map 會無限增長。
    if (!this.cleanupInterval) {
      this.startCleanupInterval();
    }
  }

  // 協調器啟動重試成功後由 CLM 呼叫補做自動加入（啟動時 DB 故障
  // 會讓取鎖被拒、自己頻道被略過，之後無路徑補回）
  public async ensureOwnChannelJoined(): Promise<void> {
    const channelName = this.ownChannelName;
    if (!channelName || !this.isConnected) return;
    if (this.channels.has(channelName.toLowerCase().replace(/^#/, ""))) return;
    const distributed = readEnv("ENABLE_DISTRIBUTED_MODE");
    const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
    if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
      logger.info("Twurple Chat", "自己頻道取鎖失敗（其他實例持有或協調器未就緒），略過自動加入");
      return;
    }
    if (!(await this.joinChannel(channelName))) {
      if (distributed && !wasHeld) {
        await distributedCoordinator.releaseChannel(channelName);
      }
      return;
    }
    // ZN：join 期間健康檢查可能 releaseAllChannels（未連線判定），
    // join 成功後複查鎖，重新取不到就離開，避免無鎖監聽且被
    // channels.has 守衛擋住永不自癒；leave 前再確認 isHeld，
    // 防誤踢期間已重新取鎖的頻道
    if (
      distributed &&
      !distributedCoordinator.isHeld(channelName) &&
      !(await distributedCoordinator.tryAcquireChannel(channelName)) &&
      !distributedCoordinator.isHeld(channelName)
    ) {
      await this.leaveChannel(channelName);
    }
  }

  // ... (保留 setupEventHandlers, joinChannel, leaveChannel methods)

  /**
   * 設定事件處理器
   */
  private setupEventHandlers(): void {
    if (!this.chatClient) return;
    // handler 綁在 this 上，舊 client quit 後的事件不能覆蓋新 client
    // 狀態（onDisconnect 把 isConnected 設 false 等），每個 handler 先驗身分。
    const client = this.chatClient;
    // 綁定此 client 的 token。重建時 currentTokenId 先換新、舊 client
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
        // XY：handleRaid 內部 try/catch 全包，fire-and-forget 加 void
        void this.handleRaid(channel, user, raidInfo, msg);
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

    // 監聽連線事件。ZN：onConnect 只是 socket 連上，IRC 驗證
    // 尚未完成，不可設 isConnected；設 false 確保驗證成功是
    // false→true 轉換（重連時舊狀態不可殘留）
    client.onConnect(() => {
      if (!isCurrent()) return;
      this.isConnected = false;
      logger.info("Twurple Chat", "已連接，等待驗證");
    });

    // ZN：驗證成功（ircv3 onRegister）才是可用連線，isConnected
    // 只在此設 true；只在 false→true 時 rejoin，避免同連線重複
    // 觸發重送 JOIN。先 rejoin 再補 own channel（並行時 own
    // 可能因已在集合被跳過、rejoin 失敗後要等健康檢查才補）
    client.onAuthenticationSuccess(() => {
      if (!isCurrent() || this.isConnected) return;
      this.isConnected = true;
      logger.info("Twurple Chat", "已連接/重連");
      void (async () => {
        await this.rejoinTrackedChannels();
        await this.ensureOwnChannelJoined();
      })().catch((err) => logger.error("Twurple Chat", "驗證成功後重新加入頻道失敗", err));
    });

    // 監聽驗證失敗（5：`connect` 在驗證完成前就回傳，IRC
    // 驗證失敗不會 reject，要靠這個事件；Twurple 自己也會用 backoff 重試，
    // handler 必須先 quit 停掉它，否則會和我方的重選 timer 打架）。
    if (typeof client.onAuthenticationFailure === "function") {
      client.onAuthenticationFailure((text: string, retryCount: number) => {
        if (!isCurrent() || clientTokenId !== this.currentTokenId) return;
        void this.handleAuthenticationFailure(text, retryCount, clientTokenId);
      });
    }

    // 取 token 時 validate 暫時性失敗（5xx/網路）會觸發
    // onTokenFetchFailure，ircv3 隨後 quit（手動斷線、不自動重連），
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

  // XY：onRefreshFailure 的 async 處理（原 inline async callback 抽出，
  // 語意不變）。markTokenInvalid/disconnect 內部已吞錯，呼叫端 catch 僅防禦。
  private async handleRefreshFailure(
    tokenId: string,
    error: Error,
    knownRefreshTokens: ReadonlySet<string | null>
  ): Promise<void> {
    // 舊 client 的 authProvider 失敗不能斷掉新 client（AM handler 身分檢查）
    if (this.currentTokenId !== tokenId) return;
    // 原始 Error 會帶 client_secret/refresh_token，只記 name/statusCode
    logger.error("Twurple Chat", "Token 刷新失敗", describeTwitchError(error));
    // 只有 400/401 才認定 refresh token 已死；其他錯誤只記 log。
    if (isAuthError(error)) {
      await this.markTokenInvalid(tokenId, knownRefreshTokens);
    }
    // await 期間已換新 token/client 不可斷新連線
    if (this.currentTokenId !== tokenId) return;
    await this.disconnect();
    this.scheduleRetry();
  }

  /**
   * IRC 驗證失敗的處理（5）：把目前這筆 token 標 INVALID、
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
      // await 期間若已換 token，不可斷新 client / 標新 token
      if (tokenId !== this.currentTokenId) return;
      if (tokenId) {
        // 先嘗試 refresh，只有 refresh token 確定失效才標 INVALID（H2 原則）
        let attemptedRefreshCipher: string | null = null;
        try {
          // ZE：唯讀查詢包 30 秒逾時——卡住時 handlingAuthFailure
          // 永遠 true、後續驗證失敗全被防重入擋下；逾時落入下方
          // catch（非 refresh-invalid）保留 token、照常斷線排重試。
          const row = await withTimeout(
            prisma.twitchToken.findUnique({
              where: { id: tokenId },
              select: { refreshToken: true },
            }),
            API_TIMEOUT_MS.LONG,
            "handleAuthenticationFailure findUnique timed out"
          );
          if (row?.refreshToken) {
            attemptedRefreshCipher = row.refreshToken;
            await refreshAndPersistToken(tokenId, row.refreshToken);
          } else {
            await this.markTokenInvalid(tokenId, new Set([null]));
          }
        } catch (refreshError) {
          if (isRefreshTokenInvalidError(refreshError)) {
            await this.markTokenInvalid(
              tokenId,
              new Set([attemptedRefreshCipher ? decryptToken(attemptedRefreshCipher) : null])
            );
          } else {
            logger.warn(
              "Twurple Chat",
              "驗證失敗後 refresh 未定論，保留 token 待重試",
              refreshError
            );
          }
        }
      }
      // await 期間可能已換新 token/client，不可斷新 client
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
        // XS：單頻道流程抽至 rejoinChannel；回傳 false 對應原 return
        // （世代已變、中止迴圈），true 對應原 continue/正常結束。
        if (!(await this.rejoinChannel(channelName, generation))) {
          return;
        }
      }
    } finally {
      if (generation === this.connectionGeneration) {
        this.reconnectInFlight = false;
      }
    }
  }

  // XS：rejoinTrackedChannels 抽出（join 前階段：世代/追蹤檢查與取鎖）。
  private async rejoinChannel(channelName: string, generation: number): Promise<boolean> {
    // 斷線後世代改變，舊迴圈中止（排隊 JOIN 已被 Twurple 清掉）
    if (generation !== this.connectionGeneration) return false;
    // 迴圈進行中被 leave 的頻道不可加回去
    if (!this.channels.has(channelName)) return true;
    // 斷線期間健康檢查可能已放鎖，重連 rejoin 前須重新取鎖，
    // 取不到（其他實例接手）就移除不 join，避免無鎖重複監聽
    const distributed = readEnv("ENABLE_DISTRIBUTED_MODE");
    const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
    if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
      if (generation !== this.connectionGeneration) return false; // MQ
      this.channels.delete(channelName);
      return true;
    }
    // 取鎖期間被 stopListening 移除，本次新取得的鎖要放掉
    if (distributed && !wasHeld && !this.channels.has(channelName)) {
      await distributedCoordinator.releaseChannel(channelName);
      return true;
    }
    // XY：取鎖 await 期間世代已變就中止，不可在新連線上送 JOIN
    // （join 後才檢查的話，頻道若已被 stop 就沒人送 PART）。
    // 不放鎖：新世代 rejoin 會沿用，disconnect 本來就不放鎖。
    if (generation !== this.connectionGeneration) return false;
    return this.joinTrackedChannel(channelName, generation, distributed && !wasHeld);
  }

  // XS：rejoinTrackedChannels 抽出（join 與 join 後複查/失敗清理，
  // 整個 try/catch 不拆開）。newlyLocked = 本次新取得鎖（原 distributed && !wasHeld）。
  private async joinTrackedChannel(
    channelName: string,
    generation: number,
    newlyLocked: boolean
  ): Promise<boolean> {
    try {
      await this.joinWithTimeout(channelName);
      if (generation !== this.connectionGeneration) return false; // 新世代接手
      // join 期間健康檢查放鎖可能清掉集合，事後再確認持有，
      // 重新取不到就離開，避免無鎖監聽
      const needsReacquire =
        readEnv("ENABLE_DISTRIBUTED_MODE") &&
        this.channels.has(channelName) &&
        !distributedCoordinator.isHeld(channelName);
      const reacquired =
        needsReacquire && (await distributedCoordinator.tryAcquireChannel(channelName));
      // XY：重新取鎖的 await 之後無條件複查世代。取鎖期間
      // disconnect/重連（新世代已重新追蹤）時，舊流程不可刪新追蹤、
      // 不可對新 client 送 PART、也不放鎖（新世代沿用）。
      if (generation !== this.connectionGeneration) return false;
      // ZN：part 前再確認 isHeld，防誤踢期間已重新取鎖的頻道
      if (needsReacquire && !reacquired && !distributedCoordinator.isHeld(channelName)) {
        this.channels.delete(channelName);
        try {
          this.chatClient?.part(channelName);
        } catch {
          /* ignore */
        }
        return true;
      }
      if (!this.channels.has(channelName)) {
        // Twurple part 回傳 void，不可 .catch
        try {
          this.chatClient?.part(channelName);
        } catch {
          // PART 已同步送出，忽略
        }
        // join 期間被 stop，本次新取得的鎖一併放掉；重新取鎖期間被
        // stop 時 stop 看到未持有不會放鎖，reacquired 的鎖也要放（XY）
        if (newlyLocked || reacquired) {
          await distributedCoordinator.releaseChannel(channelName);
        }
      }
    } catch (error) {
      // 舊世代逾時不可刪新連線已加入的頻道/放鎖
      if (generation !== this.connectionGeneration) return false;
      logger.warn("Twurple Chat", `重連後重新加入頻道失敗：${channelName}`, error);
      // 加入失敗要移除追蹤並放鎖，否則幽靈頻道續約擋其他實例，
      // CLM 也因 getStatus 看得到而不重加；下輪 requestListen 會補
      this.channels.delete(channelName);
      if (readEnv("ENABLE_DISTRIBUTED_MODE")) {
        await distributedCoordinator.releaseChannel(channelName);
      }
    }
    return true;
  }

  /** join 包 15 秒逾時，排隊請求被清掉時不永久卡死 */
  private async joinWithTimeout(channelName: string): Promise<void> {
    if (!this.chatClient) throw new Error("chat client not initialized");
    // entry 帶連線世代。斷線時 Twurple 清掉排隊 JOIN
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
    // 共用 entry 的呼叫者計數，PART 只在無人等待時送
    entry.waiters += 1;
    try {
      await withTimeout(joinPromise, 15_000, `join ${channelName} timed out`);
      entry.claimed = true;
      entry.waiters -= 1;
    } catch (error) {
      entry.waiters -= 1;
      // 逾時後排隊中的 JOIN 重連後仍會送出成功；晚到成功
      // 且頻道未被追蹤、也沒有更新的 join entry 時才 PART（clear 先
      // 執行刪 entry，所以 entry 不存在也算沒有更新的 join）
      void joinPromise.then(
        () => {
          // 延到下一個 macrotask 再判斷，讓共用 entry 的成功呼叫者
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
        // 先刪再 part，part 失敗也不放回，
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
        messageType: msg.bits && msg.bits > 0 ? MessageType.CHEER : MessageType.CHAT,
        timestamp: msg.date,
        badges: this.extractBadges(msg),
        bitsAmount: msg.bits || null,
        emotesUsed: this.extractEmotes(msg),
        twitchMessageId: msg.id,
      };

      // 2. 儲存訊息
      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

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
  // 訊息內容不再進入熱度推播（僅計數），保留參數以維持呼叫端簽章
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
        // 冷卻在 await 前先設，同波訊息不會各自查詢/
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

        // 不再附帶第三方聊天者訊息片段（避免繞過同意/暫停廣播給整個房間）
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
        messageType: MessageType.SUBSCRIPTION,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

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
        // 受贈者不是此筆記錄的主體，不把其 displayName 存進贈送者的
        // messageText（受贈者刪帳也清不到）；改固定字串。
        messageText: "Gifted sub",
        messageType: MessageType.GIFT_SUBSCRIPTION,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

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
        messageType: MessageType.RAID,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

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
        // emoteOffsets 是「表情 ID → 出現位置陣列」，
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
   * 聊天監聽是否處於不可用狀態（已初始化過、目前不在初始化中、
   * 卻沒有連線）。涵蓋未設 TWITCH_CHAT_BOT_STREAMER_ID、找不到 token、缺 client
   * 憑證、連線失敗與執行中斷線。尚未初始化（啟動中）不算，避免剛啟動就誤報。
   * ZE：initializing 超過 5 分鐘（與 server twitch 看門狗同門檻）
   * 且未連線也算不可用——登入先觸發 initialize 卡住時 server
   * 看門狗會被「已在初始化」直接返回解除，這裡是唯一可見性。
   * 已連線時重建卡住不算（舊 client 仍在監聽）。
   */
  public isUnavailable(): boolean {
    if (!this.initAttempted || this.isConnected) return false;
    return !this.initializing || Date.now() - this.initializingSince > 5 * 60_000;
  }

  /**
   * 斷開連接
   */
  public async disconnect(): Promise<void> {
    // 清掉背景重試 timer（否則 disconnect 後還會自己重連）。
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
      // 比照重建路徑先把 chatClient 設 null 並推進世代。只 quit 不清的話，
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
