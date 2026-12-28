import { logger, twurpleLoggerOptions } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { hashLogId } from "../utils/log-hash";
import {
  TimeoutError,
  withTimeout,
  API_TIMEOUT_MS,
  TWURPLE_REQUEST_TIMEOUT_MS,
} from "../utils/timeout.utils";
import { prisma } from "../db/prisma";
import { decryptToken } from "../utils/crypto.utils";
import { TokenStatus } from "./token-validation.service";
import { isRefreshTokenInvalidError, refreshAndPersistToken } from "./token-refresh";
import { markTokenInvalidIfCurrent, type TokenWriteOutcome } from "./token-persistence";
import { pickActiveStreamerToken } from "./twitch-token-picker";
import { importTwurpleChat } from "../utils/esm-import";
import { createRefreshingAuthProvider } from "./twitch-auth-provider";
import { describeTwitchError, isAuthError } from "../utils/twitch-auth-error";
import { parseStoredScopes } from "../utils/twitch-oauth.client";
import type { ChatServiceState } from "./twitch-chat-state";

// 自 twitch-chat.service 拆出，行為與原版完全相同。
// 初始化/重試/token 失效處理/驗證失敗與 disconnect。跨元件呼叫與有
// spy 的呼叫點經同步 callback 回 facade 動態分派，編排行為不變。

// 背景重試間隔。初始化失敗（無可用 token、auth 失敗、
// 最後一次重試也失敗）後 5 分鐘再試一次，讓主播重新登入後不用重啟就能恢復。
const CHAT_RETRY_DELAY_MS = 5 * 60 * 1000;

// initialize 的 timeout 類錯誤判定抽為模組層純函式。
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

export interface ChatConnectionDeps {
  setupEventHandlers: () => void;
  ensureCleanupInterval: () => void;
  stopCleanupInterval: () => void;
  clearHeatData: () => void;
}

export class ChatConnectionManager {
  // 是否已跑過 initialize（供 /api/health 判斷聊天監聽停用/失敗）。
  initAttempted = false;
  // 初始化失敗後的背景重試 timer（disconnect 時清除）。
  retryTimer: NodeJS.Timeout | null = null;
  // 防止 initialize 重入（timer 觸發時若還在初始化就跳過）。
  initializing = false;
  // initializing 起始時刻，供 isUnavailable 判定卡住——
  // 登入先觸發 initialize 並卡住時，server 那次呼叫因
  // initializing 直接返回、twitch 看門狗被解除，health 全綠。
  initializingSince = 0;
  // onAuthenticationFailure 可能連續觸發多次，只處理第一次。
  handlingAuthFailure = false;
  // addUserForToken 逾時（withTimeout 不取消底層，第一次
  // 請求可能已輪替 refresh 且晚到成功 onRefresh 落庫）的歧義
  // 記錄。實例層跨 initialize 存活（登入後 30 秒的 initialize
  // 可能早於 5 分鐘背景重試，區域集合會被清空誤標）；disconnect
  // 不清——晚到回應不因斷線消失。CHAT_RETRY_DELAY_MS 內同 token
  // 的 auth 錯誤不當失效證據，期滿後單純 auth 照標。
  lastAmbiguousInit: { tokenId: string; at: number } | null = null;

  constructor(
    private state: ChatServiceState,
    private deps: ChatConnectionDeps
  ) {}

  // initialize 抽出。查詢失敗照原樣往外拋（不加 catch）。
  // 唯讀查詢包 30 秒逾時——語句執行中卡死時 initializing
  // 永遠 true、重登入與背景重試全空轉。主池
  // statement_timeout 預設 60 秒封頂，但 30 秒 app 逾時先釋放
  // initializing；env 設 0 且 role 無預設或網路停滯時無 DB 封頂。
  // 逾時比照既有 DB 錯誤往外拋（此路徑不排重試、
  // 沿用舊連線不 quit；initializing 由 initialize 的 finally 清）。
  async isTokenActive(tokenId: string): Promise<boolean> {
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

  // initialize 抽出。未設定 bot 擁有者且非 dev 便利模式時回 null
  // 表示停用聊天監聽（warn 已在此印出）；dev 模式 botStreamerId 可為 null，
  // 呼叫端必須以回傳值是否為 null 判斷、不可看 botStreamerId。
  resolveBotConfig(): { botStreamerId: string | null; devAllowAnyOwner: boolean } | null {
    // 改走 env-schema（STREAMER_ID 已 trim、DEV 開關寬鬆布林）；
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
  async initialize(maxRetries = 3, retryDelayMs = 5000): Promise<void> {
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
        this.state.isConnected &&
        this.state.chatClient &&
        this.state.currentTokenId &&
        (await this.isTokenActive(this.state.currentTokenId))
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
      // auth 失敗標記 superseded（別路徑已換新 pair）時同一 id
      // 允許再選一次拿新 pair，否則 triedTokenIds 排除後要等 5 分鐘
      // 背景重試；只放行一次防並行刷新下無限迴圈。
      const supersededReselectIds = new Set<string>();
      let timeoutAttempts = 0;

      while (true) {
        let tokenRecord: Awaited<ReturnType<typeof pickActiveStreamerToken>>;
        try {
          // 唯讀查詢包 30 秒逾時——語句執行中卡死時
          // initializing 永遠 true、unified initialize 與 auto-join
          // 排程全擋住（主池 statement_timeout 預設 60 秒
          // 封頂，30 秒 app 逾時先行；逾時未生效/網路停滯例外
          // 見 isTokenActive）。逾時走下方既有 catch：記 log、排 5 分鐘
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

        if (this.isBotScopeMissing(tokenRecord.scopes)) {
          this.scheduleRetry();
          return;
        }

        try {
          await this.initializeInternal(tokenRecord);
          return; // 成功則直接返回
        } catch (error) {
          // 逾時歧義期間的 auth 錯誤可能是自己第一次請求
          // 輪替掉舊 refresh 的結果（列上仍舊值，守衛擋不住），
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

  // scope 已拆分：bot token 必須含 chat:read。存的 scopes 是授權
  // 當下實際值（refresh 不改 scope）可信；缺 scope 硬連只會每輪
  // 白白刷新 token 再 auth 失敗。無法解析時照常嘗試連線。
  isBotScopeMissing(rawScopes: string): boolean {
    const botScopes = parseStoredScopes(rawScopes);
    if (!botScopes || botScopes.includes("chat:read")) return false;
    logger.warn(
      "Twurple Chat",
      "聊天 bot token 缺 chat:read scope，聊天室監聽已停用。" +
        "請以 bot 帳號開啟 /api/auth/login?mode=bot 重新授權。"
    );
    return true;
  }

  // initialize catch 尾段抽出（complexity 上限）。回 true
  // 表示已退避等待、呼叫端 continue 重選；false 表示已收尾
  // （排背景重試），呼叫端 return。timeoutAttempts 由呼叫端遞增。
  async handleInitFailureTail(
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
      const delay = retryDelayMs * attempt; // 線性退避：5s, 10s
      // 歧義 auth 的 message 可能帶 refresh 明文，不印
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
    // 不設 isConnected=false——addUserForToken 等換 client
    // 前的失敗時舊 client 仍連著，假紅會讓健康檢查放掉所有
    // 分散式鎖卻仍在監聽；真的換了 client 時重建路徑已設
    // false，斷線由 onDisconnect 設。currentTokenId 同理
    // 只在換上新 client 時才換（見 initializeInternal），
    // 否則重試會被「已連線且新 token active」守衛擋下永不重建。
    // 歧義 auth 的原始 Error 可能帶 token 端點 URL
    // （refresh 明文），收尾只記分類。
    logger.error(
      "Twurple Chat",
      "連接 Twitch Chat 失敗",
      ambiguousAuth ? describeTwitchError(error) : error
    );
    this.scheduleRetry();
    return false;
  }

  // 只有 TimeoutError 算歧義——initializeInternal 唯一丟
  // 它的是 addUserForToken 的 withTimeout，底層未取消可能晚到
  // 成功；Connect Timeout/ECONNRESET 等已結束（連線階段未送達
  // 或 pair 已輪替遺失即真失效），其後 auth 照標 INVALID。
  noteInitTimeout(tokenId: string, error: unknown): void {
    if (error instanceof TimeoutError) {
      this.lastAmbiguousInit = { tokenId, at: Date.now() };
    }
  }

  isAmbiguousAuthFailure(tokenId: string, error: unknown): boolean {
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
   * 排背景重試。只排一個；`unref` 避免擋住行程退出；
   * `disconnect` 時清除。
   */
  scheduleRetry(delayMs = CHAT_RETRY_DELAY_MS): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      // initialize 仍可能在內部 try 外拋錯（如 isTokenActive DB 錯誤），
      // 補 catch 避免 unhandledRejection 只剩 log 無脈絡
      void this.initialize().catch((err) =>
        logger.error("Twurple Chat", "背景重試初始化失敗", err)
      );
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /**
   * 把一筆 token 標成 INVALID。只改 status，不動
   * failureCount（那是驗證排程的計數）。
   */
  async markTokenInvalid(
    tokenId: string,
    knownRefreshTokens: ReadonlySet<string | null>
  ): Promise<TokenWriteOutcome | "error"> {
    try {
      // 寫入包 30 秒逾時——auth 失敗換 token 迴圈 await
      // 這裡，卡住擋 initialize 且 initializing 不清；逾時走
      // 既有 catch 只 log（本輪 triedTokenIds 已排除該 token，
      // 下輪可能再挑到、再標）。世代守衛寫入，逾時後晚到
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
  async initializeInternal(
    tokenRecord: NonNullable<Awaited<ReturnType<typeof pickActiveStreamerToken>>>
  ): Promise<void> {
    const { ChatClient } = await importTwurpleChat();

    const clientId = readEnv("TWITCH_CLIENT_ID") ?? "";
    const clientSecret = readEnv("TWITCH_CLIENT_SECRET") ?? "";

    if (!clientId || !clientSecret) {
      logger.warn(
        "Twurple Chat",
        "缺少 TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET，聊天室監聽已停用。"
      );
      return;
    }

    // 解密 Token
    // 呼叫端與 pickActiveStreamerToken 都已保證 refreshToken
    // 非 null，跨函式後 TS 看不到；明確 throw（非 auth 錯誤，走背景重試），
    // 不可用空字串代替，否則 Twurple 會把 token 標成 INVALID
    if (!tokenRecord.refreshToken) {
      throw new Error("聊天 bot token 缺少 refresh token");
    }
    const accessToken = decryptToken(tokenRecord.accessToken);
    const refreshToken = decryptToken(tokenRecord.refreshToken);

    // onRefresh 落庫統一走工廠（欄位見 token-persistence）
    // 刷新失敗回調經工廠註冊（附世代集合）：之前 provider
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
    // 與啟動流程約 300 秒；逾時丟 TimeoutError，由 isRetryableInitError
    // 以型別判定走既有退避重試。
    // expiresIn 為「剩餘秒數」，obtainmentTimestamp 必須配現在時刻，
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
      TWURPLE_REQUEST_TIMEOUT_MS,
      "Chat addUserForToken timed out"
    );

    // 建立 Chat Client（先 quit 舊的，避免多條連線同時收訊息重複計數）
    if (this.state.chatClient) {
      try {
        this.state.chatClient.quit();
      } catch {
        // 舊 client 已斷線時 quit 可能 throw，忽略
      }
      this.state.chatClient = null;
      this.state.isConnected = false;
      // 重建 client 推進世代，舊 rejoin 迴圈中止、新 client 完整重加
      this.state.connectionGeneration += 1;
      this.state.reconnectInFlight = false;
      this.state.pendingJoins.clear();
    }
    // ChatClientInterface 是 Pick<ChatClient> 真型別，不再雙重斷言
    this.state.chatClient = new ChatClient({
      authProvider,
      // 只監聽不發訊息：readOnly 只需 chat:read，不請求 chat:edit
      readOnly: true,
      channels: [], // 初始為空，稍後動態加入
      logger: twurpleLoggerOptions("Twurple Chat"),
    });
    // 換上新 client 才換 currentTokenId（setupEventHandlers
    // 以它綁定 handler 身分）；換 client 前失敗時舊 token/client
    // 仍是現行狀態，重試不會被已連線守衛誤擋。
    this.state.currentTokenId = tokenRecord.id;
    // 自動加入自己的頻道（即使未開台也能監聽），驗證成功後由
    // onAuthenticationSuccess 補做；無頻道時清掉舊值，避免換
    // token 後加入舊頻道。channelName 為英文 login，非 displayName。
    this.state.ownChannelName = tokenRecord.streamer?.channels?.[0]?.channelName ?? null;

    this.deps.setupEventHandlers();

    // Twurple connect() 是同步 void，只啟動連線；IRC 驗證
    // 完成前不可宣稱已連線（原介面誤寫 Promise<void>、await 後
    // 立刻 isConnected=true 造成 health 假綠與提早 join）。
    // isConnected 只由 onAuthenticationSuccess 設 true。
    this.state.chatClient.connect();
    this.state.notInitializedWarned = false; // 重設警告 flag
    // 不記 displayName 明文，改記 hashLogId。
    logger.info(
      "Twurple Chat",
      `正在連接 Twitch Chat: streamer=${hashLogId(tokenRecord.streamerId)} (自動刷新)`
    );

    // disconnect 會清掉 cleanup interval；背景重試後重新初始化時要重開，
    // 否則熱度追蹤的 Map 會無限增長。
    this.deps.ensureCleanupInterval();
  }

  // onRefreshFailure 的 async 處理（原 inline async callback 抽出，
  // 語意不變）。markTokenInvalid/disconnect 內部已吞錯，呼叫端 catch 僅防禦。
  async handleRefreshFailure(
    tokenId: string,
    error: Error,
    knownRefreshTokens: ReadonlySet<string | null>
  ): Promise<void> {
    // 舊 client 的 authProvider 失敗不能斷掉新 client（handler 身分檢查）
    if (this.state.currentTokenId !== tokenId) return;
    // 原始 Error 會帶 client_secret/refresh_token，只記 name/statusCode
    logger.error("Twurple Chat", "Token 刷新失敗", describeTwitchError(error));
    // 只有 400/401 才認定 refresh token 已死；其他錯誤只記 log。
    if (isAuthError(error)) {
      await this.markTokenInvalid(tokenId, knownRefreshTokens);
    }
    // await 期間已換新 token/client 不可斷新連線
    if (this.state.currentTokenId !== tokenId) return;
    await this.disconnect();
    this.scheduleRetry();
  }

  /**
   * IRC 驗證失敗的處理：把目前這筆 token 標 INVALID、
   * 停掉 Twurple 自己的重試迴圈、排背景重選。可能連續觸發多次，只處理第一次。
   */
  async handleAuthenticationFailure(
    text: string,
    retryCount: number,
    expectedTokenId?: string | null
  ): Promise<void> {
    if (this.handlingAuthFailure) return;
    this.handlingAuthFailure = true;
    try {
      logger.error("Twurple Chat", `聊天驗證失敗（第 ${retryCount} 次）：${text}`);
      this.state.isConnected = false;
      const tokenId = expectedTokenId ?? this.state.currentTokenId;
      // await 期間若已換 token，不可斷新 client / 標新 token
      if (tokenId !== this.state.currentTokenId) return;
      if (tokenId) {
        // 先嘗試 refresh，只有 refresh token 確定失效才標 INVALID
        let attemptedRefreshCipher: string | null = null;
        try {
          // 唯讀查詢包 30 秒逾時——卡住時 handlingAuthFailure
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
      if (tokenId !== this.state.currentTokenId) return;
      await this.disconnect();
      this.scheduleRetry();
    } finally {
      this.handlingAuthFailure = false;
    }
  }

  /**
   * 斷開連接
   */
  async disconnect(): Promise<void> {
    // 清掉背景重試 timer（否則 disconnect 後還會自己重連）。
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.state.currentTokenId = null;

    // Memory: Clear cleanup interval
    this.deps.stopCleanupInterval();

    if (this.state.chatClient) {
      // 比照重建路徑先把 chatClient 設 null 並推進世代。只 quit 不清的話，
      // joinChannel 的 !chatClient 守衛擋不到，之後每次 auto-join 都對已 quit
      // 的 client 呼叫 join（Twurple 內部 rate limiter 已釋放，必 throw），
      // 每頻道每輪各記一筆 ERROR 洗版，直到 bot 重新登入。
      const client = this.state.chatClient;
      this.state.chatClient = null;
      this.state.isConnected = false;
      this.state.connectionGeneration += 1;
      this.state.reconnectInFlight = false;
      this.state.pendingJoins.clear();
      this.state.channels.clear();
      // Memory: Clear heat tracking Maps on disconnect
      this.deps.clearHeatData();
      try {
        client.quit();
      } catch {
        // 舊 client 已斷線時 quit 可能 throw，忽略
      }
      logger.info("Twurple Chat", "手動斷線");
    }
  }
}
