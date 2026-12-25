/**
 * Twurple EventSub Service
 * 使用 @twurple/eventsub-http 處理 Twitch EventSub Webhook 事件
 *
 * 功能：
 * - stream.online: 頻道開台即時通知
 * - stream.offline: 頻道關台即時通知
 * - channel.update: 頻道資訊變更通知（僅 shared/eventsub 模式訂閱；
 *   預設 job 模式 handler 直接 return，不訂以省 cost quota，WL）
 *
 * 需要配置：
 * - EVENTSUB_SECRET: Webhook 驗證密鑰
 * - EVENTSUB_CALLBACK_URL: 公開的 HTTPS URL (可用 ngrok)
 */

// import type {
//   EventSubMiddleware,
//   EventSubStreamOnlineEvent,
//   EventSubStreamOfflineEvent,
//   EventSubChannelUpdateEvent,
// } from "@twurple/eventsub-http";
// import type { ApiClient } from "@twurple/api";
import type { Application, NextFunction, Request, Response } from "express";
import { isPoolAcquireTimeout, isTransientDbError } from "../utils/db-errors";

// Types for database query results
interface ChannelResult {
  id: string;
  streamerId: string | null;
  channelName: string;
  twitchChannelId: string;
  isLive: boolean;
  isMonitored: boolean;
  currentViewerCount: number | null;
  currentStreamStartedAt: Date | null;
  currentGameName: string | null;
}

interface StreamSessionResult {
  id: string;
  channelId: string;
  startedAt: Date;
  endedAt: Date | null;
  durationSeconds: number | null;
  title: string | null;
  category: string | null;
}
import { twurpleAuthService } from "./twurple-auth.service";
import { webSocketGateway } from "./websocket.gateway";
import { endStreamSession } from "./stream-session.service";
import { prisma } from "../db/prisma";
import { logger, twurpleLoggerOptions } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { readEnv } from "../config/env-schema";
import {
  markEventSubStreamOffline,
  markStreamOnlineTransition,
  shouldEmitStreamOffline,
  shouldEmitStreamOnline,
} from "../utils/stream-transition-tracker";
import { retryDatabaseOperation } from "../utils/db-retry";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { importTwurpleApi, importTwurpleEventSub } from "../utils/esm-import";
import { TokenStatus } from "../types/db-values";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { getSessionWriteAuthority } from "../config/session-write-authority";
import { CacheTags, WriteGuardKeys } from "../constants";
import { cacheManager } from "../utils/cache-manager";
import { lockFollowOwnerEligible } from "../utils/viewer-eligibility";
import { createThrottledWarn } from "../utils/throttled-warn";

// EventSub 路由錯誤（假簽名非 JSON、%FF 解碼失敗等）
// 匿名可無限觸發，log 必須節流，不能逐筆印 stack。
const warnEventSubRequestError = createThrottledWarn("TwurpleEventSub", "EventSub request error");

/**
 * EventSub 先寫入開台/下播時，Helix job 之後看到 DB 已
 * 一致、不會補清追蹤頻道列表快取，前端輪詢拿到舊快取會讓狀態來回跳
 * 最多約 3 分鐘。真的改變 DB 狀態後、推播前清 tag；失敗只 warn 不擋推播。
 */
export async function invalidateViewerChannelsCache(
  channelId?: string,
  streamerId?: string | null
): Promise<void> {
  try {
    await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
    // 頻道詳細頁 BFF 快取帶 channel: tag，開台/下播
    // 也要清，否則 LIVE 徽章最長 stale 約 3.5 分鐘
    if (channelId) {
      await cacheManager.invalidateTag(`channel:${channelId}`);
    }
    // EventSub 寫 session 模式下 streamer: tag 也要清
    if (streamerId) {
      await cacheManager.invalidateTag(`streamer:${streamerId}`);
    }
  } catch (error) {
    logger.warn("TwurpleEventSub", "Failed to invalidate viewer channels cache", error);
  }
}

const SESSION_WRITE_AUTHORITY = getSessionWriteAuthority();
const EVENTSUB_WRITES_SESSION = SESSION_WRITE_AUTHORITY !== "job";
const EVENTSUB_DB_RETRY_OPTIONS = {
  maxRetries: 4,
  initialDelayMs: 400,
  maxDelayMs: 6000,
  backoffMultiplier: 2,
  jitterMs: 300,
};

// EventSub 配置介面
interface EventSubConfig {
  /**
   * Webhook 驗證密鑰
   * 用於驗證來自 Twitch 的請求簽名
   */
  secret: string;
  /**
   * 公開的 HTTPS URL (不含路徑)
   * 例如: https://abc123.ngrok.io
   */
  hostName: string;
  /**
   * Webhook 路徑前綴
   * 預設: /api/eventsub
   */
  pathPrefix?: string;
}

// EventSub 訂閱物件介面
interface EventSubSubscription {
  id: string;
  type: string;
  status: string;
  condition: Record<string, unknown>;
  created_at: string;
  cost: number;
  transport?: {
    method: string;
    callback: string;
  };
  // Helix 物件的 transport 在 _transport（getter 只有 transportMethod）
  _transport?: {
    method?: string;
    callback?: string;
  };
}

// ApiClient 類型（用於類型斷言）
type ApiClientWithEventSub = {
  eventSub: {
    getSubscriptions(): Promise<{ data: EventSubSubscription[] }>;
    getSubscriptionsPaginated?: () => {
      getAll(): Promise<EventSubSubscription[]>;
    };
    getSubscriptionsForUserPaginated?: (userId: string) => {
      getAll(): Promise<EventSubSubscription[]>;
    };
    deleteSubscription(id: string): Promise<void>;
    deleteAllSubscriptions(): Promise<void>;
  };
};

// channel.cheer 需要實況主授權 bits:read。觀眾追蹤帶進來
// 的外部頻道從未登入本站，訂閱必定 403；舊寫法仍每 60–90 分鐘重打一次
// 無效 POST 並各印一筆 ERROR，呼叫量隨監控頻道數線性成長、還吃 app token
// 額度。改以 DB 證據判定授權：頻道所屬 streamer 有 active 且 scopes 含
// bits:read 的 token 才訂 cheer；實況主日後登入授權，30 分鐘 reconcile
// 會補訂（見 processMonitoredChannelSubscriptions），不必等重啟。
interface MonitoredChannelRow {
  twitchChannelId: string;
  channelName: string;
  streamer?: { twitchTokens: Array<{ id: string }> } | null;
}

const MONITORED_CHANNEL_SELECT = {
  twitchChannelId: true,
  channelName: true,
  streamer: {
    select: {
      twitchTokens: {
        where: { status: TokenStatus.ACTIVE, scopes: { contains: "bits:read" } },
        select: { id: true },
        take: 1,
      },
    },
  },
} as const;

function hasCheerAuthorization(channel: MonitoredChannelRow): boolean {
  return (channel.streamer?.twitchTokens.length ?? 0) > 0;
}

interface ChannelCheerEventInput {
  broadcasterId: string;
  broadcasterDisplayName: string;
  userId?: string;
  userDisplayName?: string;
  bits: number;
  message?: string;
  isAnonymous: boolean;
}

// XF：訂閱建立用的事件/middleware 型別（原定義在 subscribeToChannel 內）。
// cheer 事件與 ChannelCheerEventInput 欄位相同，直接沿用。
interface StreamOnlineEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
  startDate: Date;
}
interface StreamOfflineEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
}
interface ChannelUpdateEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
  streamTitle: string;
  categoryName: string;
}
type EventSubListenerMiddleware = {
  onStreamOnline: (
    channelId: string,
    callback: (event: StreamOnlineEvent) => Promise<void>
  ) => Promise<{ stop: () => void } | void>;
  onStreamOffline: (
    channelId: string,
    callback: (event: StreamOfflineEvent) => Promise<void>
  ) => Promise<{ stop: () => void } | void>;
  onChannelUpdate: (
    channelId: string,
    callback: (event: ChannelUpdateEvent) => Promise<void>
  ) => Promise<{ stop: () => void } | void>;
  onChannelCheer: (
    channelId: string,
    callback: (event: ChannelCheerEventInput) => Promise<void>
  ) => Promise<{ stop: () => void } | void>;
};

// XF：遠端訂閱以 callback 後綴（即 Twurple subscription id，
// topic.channelId；channel.update 的 id 是 channel.update.v2.<channelId>）
// 索引，只收本服務 callback 前綴、且後綴不含路徑分隔的列。
// YH：健康列（enabled/pending）與壞狀態列分開索引。同一後綴可能
// 同時有死列與健康列（撤銷後重建成功、死列未清），單一 Map 後者
// 覆蓋前者會讓 queueMissing 誤判遺失、丟掉健康 entry 重建後 409
// 不收斂；健康列優先，壞列另列清單由 sweep 刪除。
function indexRemoteSubscriptions(
  remote: EventSubSubscription[],
  callbackUrlPrefix: string
): {
  healthyById: Map<string, EventSubSubscription>;
  brokenRows: Array<{ remoteId: string; sub: EventSubSubscription }>;
} {
  const healthyById = new Map<string, EventSubSubscription>();
  const brokenRows: Array<{ remoteId: string; sub: EventSubSubscription }> = [];
  for (const sub of remote) {
    const callback = sub._transport?.callback ?? sub.transport?.callback;
    if (!callback?.startsWith(callbackUrlPrefix)) continue;
    const id = callback.slice(callbackUrlPrefix.length);
    if (id.includes("/")) continue;
    if (sub.status === "enabled" || sub.status === "webhook_callback_verification_pending") {
      // YM：同後綴 enabled 與 pending 並存時保留 enabled（adopt 只收
      // enabled，pending 覆蓋會讓 adopt 跳過、409 不收斂）
      const existing = healthyById.get(id);
      if (!existing || (existing.status !== "enabled" && sub.status === "enabled")) {
        healthyById.set(id, sub);
      }
    } else {
      brokenRows.push({ remoteId: id, sub });
    }
  }
  return { healthyById, brokenRows };
}

// YH：遠端列是否屬本服務且為該頻道（callback 前綴相符、後綴末段
// 為頻道 id、condition 有值時相符）。退訂逐列比對用，不用 Map 索引，
// 同後綴重複列也要全刪。
function isOwnSubscriptionRow(
  sub: EventSubSubscription,
  callbackUrlPrefix: string,
  twitchChannelId: string
): boolean {
  const callback = sub._transport?.callback ?? sub.transport?.callback;
  if (!callback?.startsWith(callbackUrlPrefix)) return false;
  const suffix = callback.slice(callbackUrlPrefix.length);
  if (suffix.includes("/") || suffix.split(".").pop() !== twitchChannelId) return false;
  const condition = sub.condition as { broadcaster_user_id?: string } | undefined;
  return !condition?.broadcaster_user_id || condition.broadcaster_user_id === twitchChannelId;
}

class TwurpleEventSubService {
  // EventSubMiddleware 透過動態導入，使用 unknown 類型
  private middleware: unknown = null;
  // ApiClient 透過動態導入，使用 unknown 類型
  private apiClient: unknown = null;
  private isInitialized = false;
  private subscribedChannels: Set<string> = new Set();
  // authorization_revoked / user_removed 等不可重訂的撤銷，
  // 記下來讓 reconcile 跳過，避免每輪都打一輪 Twitch API 必失敗。
  // 撤銷標記帶時間戳、1 小時過期；重新授權後 reconcile 可補訂，
  // 不必等程序重啟（建立仍 403 時 onSubscriptionCreateFailure 會重新標記）
  private revokedChannels: Map<string, number> = new Map();
  private isRevokedChannel(twitchChannelId: string): boolean {
    const at = this.revokedChannels.get(twitchChannelId);
    if (at === undefined) return false;
    if (Date.now() - at >= 60 * 60 * 1000) {
      this.revokedChannels.delete(twitchChannelId);
      return false;
    }
    return true;
  }
  // 被撤銷的單一 topic 待重建（只重建該 topic，不要
  // 四個全重建，否則還活著的訂閱回 409 又觸發建立失敗、每輪迴圈）。
  private pendingTopicResubscribe = new Map<string, Set<string>>();
  // cheer 403（缺 bits:read）時間，1 小時後 reconcile 再試，
  // 實況主之後授權不必等重啟；pending 保留不丟
  private cheerForbiddenAt = new Map<string, number>();
  // 建立失敗補訂次數上限，避免無限迴圈
  private createFailureRetries = new Map<string, { count: number; lastAt: number }>();
  // 保存 Twurple subscription 物件，unsubscribe 時用
  // stop 清 Twurple 內部快取，否則頻道恢復監控時 start 以為已恢復、
  // 不打 API，Twitch 端其實沒有訂閱。
  // 記錄 topic，重建單一 topic 前可先 stop 並移除舊物件。
  private subscriptionObjects = new Map<
    string,
    Array<{
      topic: string;
      createdAt: number;
      subscription: { stop: () => void; verified?: boolean };
    }>
  >();
  private reconcileTimer: NodeJS.Timeout | null = null;
  // 大量撤銷只排一次 reconcile（單一計時器合併），且
  // reconcile 不重入；執行中又被要求則結束後再補跑一次。
  private revokeReconcileTimer: NodeJS.Timeout | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private reconcileRerunRequested = false;
  // 取消訂閱時非 404 的 deleteSubscription 失敗累計數（getStatus 公開）。
  private unsubscribeDeleteFailures = 0;
  // YH：退訂未完成的頻道（遠端列刪除非 404 失敗或列表查詢失敗）。
  // unsubscribeFromChannel 已 stop 本地物件並移出 subscribedChannels，
  // 不記下來 reconcile 退訂迴圈看不到、遠端列佔 quota 永不重試；
  // 下輪 reconcile 對仍未監控者重跑退訂，恢復監控或退訂成功即移除。
  private pendingUnsubscribeChannels = new Set<string>();
  // YM：撤銷通知到達時間（key 為 Twurple subscription id，topic.channelId）。
  // 遠端列表抓取期間收到撤銷時，列表快照的 enabled 列已是舊狀態，
  // adopt 須跳過，否則 resume 假存活、補訂延後一輪以上。
  private revokedRemoteAt = new Map<string, number>();
  // YM：刪除進行中的遠端訂閱 id（Helix id）。刪除逾時後可能仍在背景
  // 完成，該列不可 adopt，否則晚到的刪除生效後變假存活。
  private inFlightDeleteIds = new Set<string>();
  // YM：本輪 reconcile 遠端呼叫逾時次數，達 3 次熔斷（後續遠端呼叫
  // 直接拋錯走既有失敗路徑），避免大量壞列逐筆各等 30 秒拖住整輪。
  private remoteTimeoutsThisReconcile = 0;
  // middleware 已 apply 旗標，重試初始化不重複掛路由
  private middlewareApplied = false;
  // 本服務 callback 前綴，reconcile 比對遠端訂閱歸屬用
  private callbackUrlPrefix: string | null = null;
  // cheer 在交易開始前遇暫時性 DB 錯誤的退避重試進行中筆數（上限保護）
  private cheerRetryInFlight = 0;

  private async withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
    return retryDatabaseOperation(operation, EVENTSUB_DB_RETRY_OPTIONS);
  }

  // YZ：啟動 subscribeToMonitoredChannels 與 runReconcile 共用的
  // 監控頻道查詢原本無逾時——語句執行中卡死（無 statement_timeout）
  // 時啟動永遠到不了 isInitialized／reconcile timer，reconcile 的
  // reconcilePromise 也永不清除、之後每輪全被防重入擋下。唯讀查詢
  // 在 retry 內層包 30 秒逾時（比照 YL/YR）：TimeoutError 非
  // transient，逾時不重試、直接拋給兩呼叫端既有 catch（啟動照常
  // 完成、60 秒後補訂；reconcile 本輪放棄、下輪再來）。等鎖者由
  // lock_timeout 20 秒先回 55P03 並經 retry（共 5 次嘗試，約
  // 106 秒）——那是等鎖的既有上限，不在此另截。被放棄查詢仍占
  // 一條池連線直到 DB／網路自行結束。逾時訊息用 "timed out"
  // 不含 "timeout"：測試的 db-retry mock 以 /timeout/i 判重試。
  private async fetchMonitoredChannels() {
    return this.withDbRetry(() =>
      withTimeout(
        prisma.channel.findMany({
          where: { isMonitored: true },
          select: MONITORED_CHANNEL_SELECT,
        }),
        API_TIMEOUT_MS.LONG,
        "fetchMonitoredChannels timed out"
      )
    );
  }

  // XF：pending topic 一律就地加進既有 Set（reconcile 快照持有原 Set
  // 參照，換新 Set 會漏讀 await 期間新增的 topic）。單數參數避免
  // string 誤傳被當 Iterable 逐字元加入。
  private addPendingTopic(twitchChannelId: string, topic: string): void {
    const topics = this.pendingTopicResubscribe.get(twitchChannelId) ?? new Set();
    topics.add(topic);
    this.pendingTopicResubscribe.set(twitchChannelId, topics);
  }

  // XF：已有排程就不再排，同一波撤銷/建立失敗合併成一次 reconcile。
  private scheduleRevokeReconcile(): void {
    if (this.revokeReconcileTimer) return;
    this.revokeReconcileTimer = setTimeout(() => {
      this.revokeReconcileTimer = null;
      void this.reconcileSubscriptions();
    }, 60_000);
    this.revokeReconcileTimer.unref?.();
  }

  // XF：清 Twurple _twitchSubscriptions 舊快取（不清的話重訂會 resume
  // 死訂閱不打 API）。以 method 呼叫保住 middleware 的 this；
  // 例外不吞，兩處呼叫端語意不同（job 刪除路徑拋錯跳過 log、
  // 遺失補訂路徑自行 try/catch 後仍排 pending）。
  private dropTwurpleSubscription(remoteId: string): void {
    const middleware = this.middleware as {
      _dropTwitchSubscription?: (id: string) => void;
    } | null;
    middleware?._dropTwitchSubscription?.(remoteId);
  }

  /**
   * 初始化 EventSub 服務
   * @param app Express 應用實例
   * @param config EventSub 配置
   */
  public async initialize(app: Application, config: EventSubConfig): Promise<void> {
    if (this.isInitialized) {
      logger.warn("TwurpleEventSub", "Service already initialized");
      return;
    }

    try {
      // 1. 驗證配置
      if (!config.secret || config.secret.length < 10) {
        throw new Error("EVENTSUB_SECRET must be at least 10 characters");
      }
      if (!config.hostName) {
        throw new Error("hostName (EVENTSUB_CALLBACK_URL) is required");
      }

      // 2. 獲取 App Auth Provider
      const authProvider = await twurpleAuthService.getAppAuthProvider();
      const { ApiClient } = await importTwurpleApi();
      const apiClient = new ApiClient({
        authProvider,
        logger: twurpleLoggerOptions("TwurpleEventSub"),
      });
      this.apiClient = apiClient;

      // 3. 解析 hostname (移除 protocol 和路徑)
      const url = new URL(config.hostName);
      const hostName = url.hostname;
      // 比照 Twurple _buildHookUrl 組 callback 前綴（pathPrefix 去頭尾斜線）
      const trimmedPrefix = (config.pathPrefix || "/api/eventsub").replace(/^\/|\/$/g, "");
      this.callbackUrlPrefix = `https://${hostName}${trimmedPrefix ? `/${trimmedPrefix}` : ""}/event/`;

      logger.info("TwurpleEventSub", `使用 Hostname 初始化中: ${hostName}`);

      // 4. 創建 EventSub Middleware（KG：重試時沿用已 apply 的 middleware）
      if (!this.middleware) {
        const { EventSubMiddleware } = await importTwurpleEventSub();
        this.middleware = new EventSubMiddleware({
          apiClient,
          hostName,
          pathPrefix: config.pathPrefix || "/api/eventsub",
          secret: config.secret,
          logger: twurpleLoggerOptions("TwurpleEventSub"),
        });
      }

      // 5. 將 middleware 應用到 Express (必須在其他 body-parser 之前)
      if (!this.middlewareApplied) {
        // Twurple 另掛 POST <prefix>/:id legacy handler，
        // 只比對 Host 不驗簽就 deleteSubscription，匿名可刪訂閱；先註冊
        // guard 固定 404（event/:id 兩段路徑不受影響）。
        // 同時 event handler 驗簽前以 getRawBody 無上限讀 body，先擋
        // 無簽名標頭或 Content-Length 超過 256KB 的請求（不讀 stream）。
        const prefix = (config.pathPrefix || "/api/eventsub").replace(/\/$/, "");
        app.post(`${prefix}/event/:id`, (req, res, next) => {
          const len = Number(req.headers["content-length"]);
          if (!req.headers["twitch-eventsub-message-signature"] || !Number.isFinite(len)) {
            res.status(400).end("Not OK");
            return;
          }
          if (len > 256 * 1024) {
            res.status(413).end("Payload Too Large");
            return;
          }
          next();
        });
        app.post(`${prefix}/:id`, (_req, res) => {
          res.status(404).end("Not OK");
        });
        await (this.middleware as { apply: (app: Application) => Promise<void> }).apply(app);
        // initialize 在全域 error handler 之後才掛路由，
        // Twurple handler 的 next(e)（驗簽前 JSON.parse 非 JSON body 拋
        // SyntaxError）與 :id 解碼失敗（%FF）會落到 Express 預設處理，
        // 逐筆 console.error 印完整 stack 且 /eventsub 跳過限流，匿名可
        // 無上限灌 log。補 prefix 專屬 error handler：節流 warn + 400。
        app.use(prefix, (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
          warnEventSubRequestError(err);
          if (!res.headersSent) {
            res.status(400).end("Not OK");
          }
        });
        this.middlewareApplied = true;
      }
      logger.info("TwurpleEventSub", "EventSub Middleware 已應用至 Express");

      // 6. 標記為就緒 (開始接收事件)
      // markAsReady 打網路，暫時失敗要退避重試；
      // isInitialized 只在全部步驟成功後才設，失敗可重新 initialize。
      // YZ 記錄（刻意不包短逾時 race）：底層
      // _resumeExistingSubscriptions 抓遠端訂閱列表，Twurple
      // ApiClient 無 app 層請求逾時，靠 undici headers/body 約
      // 300 秒切斷（見 twitch-helix.service 註解）；5 attempt 全卡
      // 約 26 分鐘起才 throw、觸發 server 5 分鐘後重試（取 token、
      // 分頁多頁更久）。不可用 30 秒 race 修：同一 ApiClient 的
      // rate limiter 在 batch 執行中把後續請求排隊等整批完成，
      // 重試請求只會排在卡住者後面、反而延後恢復；被放棄者晚到
      // 成功還可能對已訂閱頻道以舊快照重跑 start。期間 jobs／
      // Twitch timer 已先排程不受影響，只有 EventSub 訂閱延後。
      let markAsReadyError: unknown;
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          await (this.middleware as { markAsReady: () => Promise<void> }).markAsReady();
          markAsReadyError = undefined;
          break;
        } catch (error) {
          markAsReadyError = error;
          logger.warn(
            "TwurpleEventSub",
            `markAsReady 失敗（第 ${attempt}/5 次），退避後重試`,
            error
          );
          if (attempt < 5) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
          }
        }
      }
      if (markAsReadyError) throw markAsReadyError;
      logger.info("TwurpleEventSub", "EventSub 服務已就緒，開始監聽事件");

      // 7. 訂閱所有被監控的頻道
      this.registerSubscriptionListeners();
      await this.subscribeToMonitoredChannels();
      // 訂閱不能只在啟動時建立。新監控頻道、被撤銷的
      // 訂閱都要靠定期 reconcile 修復，否則即時事件無聲停止到重啟。
      if (!this.reconcileTimer) {
        this.reconcileTimer = setInterval(
          () => void this.reconcileSubscriptions(),
          readEnv("EVENTSUB_RECONCILE_INTERVAL_MS")
        );
        this.reconcileTimer.unref?.();
      }
      this.isInitialized = true;
    } catch (error) {
      logger.error("TwurpleEventSub", "服務初始化失敗", error);
      throw error;
    }
  }

  private registerSubscriptionListeners(): void {
    const middleware = this.middleware as {
      onRevoke?: (handler: (subscription: unknown, status: string) => void) => void;
      onSubscriptionCreateFailure?: (
        handler: (subscription: unknown, error: Error) => void
      ) => void;
    } | null;
    if (!middleware) return;

    // Twurple EventSubSubscription 沒有公開 condition；公開的是
    // authUserId 與 id（格式 stream.online.<userId>）。
    const broadcasterIdOf = (subscription: unknown): string | null => {
      const sub = subscription as { authUserId?: string | null; id?: string };
      if (sub?.authUserId) return sub.authUserId;
      const last = sub?.id?.split(".").pop();
      return last || null;
    };
    const topicOf = (subscription: unknown): string | null => {
      const id = (subscription as { id?: string })?.id;
      if (!id) return null;
      const parts = id.split(".");
      return parts.length > 1 ? parts.slice(0, -1).join(".") : null;
    };

    middleware.onRevoke?.((subscription, status) => {
      // YM：記錄撤銷時刻，adopt 跳過抓取期間被撤銷的舊快照列
      const revokedId = (subscription as { id?: string })?.id;
      if (revokedId) this.revokedRemoteAt.set(revokedId, Date.now());
      const broadcasterId = broadcasterIdOf(subscription);
      // broadcasterId 以 hashLogId 記錄，不寫明文
      logger.warn("TwurpleEventSub", `訂閱被撤銷：${hashLogId(broadcasterId)} (${status})`);
      if (!broadcasterId) return;
      // 撤銷後移除該 topic 的訂閱物件。Twurple revoke 不清物件上的
      // _twitchSubscriptionData，留著會被 QH 活訂閱判斷誤認仍存活、永不補訂
      const revokedTopic = topicOf(subscription);
      if (revokedTopic) {
        const list = this.subscriptionObjects.get(broadcasterId);
        if (list) {
          const kept = list.filter(
            (entry) =>
              entry.topic !== revokedTopic &&
              !(entry.topic === "channel.update" && revokedTopic === "channel.update.v2")
          );
          if (kept.length > 0) this.subscriptionObjects.set(broadcasterId, kept);
          else this.subscriptionObjects.delete(broadcasterId);
        }
      }
      const retryable =
        status === "notification_failures_exceeded" ||
        status === "webhook_callback_verification_failed";
      if (revokedTopic === "channel.cheer" && status === "authorization_revoked") {
        // YH：cheer 授權被撤銷只影響 cheer，比照建立失敗 403 路徑
        // 只節流 cheer 1 小時；標記整個頻道會連核心 topic 的補訂與
        // 遺失偵測一起停 1 小時（健康核心訂閱本身不受影響）。
        this.cheerForbiddenAt.set(broadcasterId, Date.now());
        this.addPendingTopic(broadcasterId, revokedTopic);
      } else if (retryable) {
        this.revokedChannels.delete(broadcasterId);
        const topic = topicOf(subscription);
        if (topic) this.addPendingTopic(broadcasterId, topic);
        this.scheduleRevokeReconcile();
      } else {
        this.revokedChannels.set(broadcasterId, Date.now());
        this.subscribedChannels.delete(broadcasterId);
      }
    });

    middleware.onSubscriptionCreateFailure?.((subscription, error) => {
      const broadcasterId = broadcasterIdOf(subscription);
      const statusCode =
        (error as { statusCode?: number; status?: number })?.statusCode ??
        (error as { status?: number })?.status;
      const topic = topicOf(subscription);
      // cheer 403 是缺 bits:read 的常態（授權已撤銷但 DB token 尚未
      // 更新等），降 debug 不印 stack，避免淹沒真正的建立失敗。
      // broadcasterId 以 hashLogId 記錄，不寫明文
      if (topic === "channel.cheer" && statusCode === 403) {
        logger.debug(
          "TwurpleEventSub",
          `cheer 訂閱缺 bits:read 授權，略過：${hashLogId(broadcasterId)}`
        );
      } else {
        logger.error("TwurpleEventSub", `訂閱建立失敗：${hashLogId(broadcasterId)}`, error);
      }
      // 不要因此把頻道從 subscribedChannels 移除：單一 topic 建立失敗
      // （例如 409 已存在）不代表其他 topic 沒訂閱，移除會造成 reconcile
      // 每輪重建迴圈。
      // 暫時性失敗（5xx/429/網路）排補訂，否則該 topic
      // 永遠不存在、cheer Bits 永久漏記。409 已存在與 403 缺 scope 不重試。
      if (!broadcasterId) return;
      if (statusCode === 403) {
        // 核心 topic 缺授權才標記撤銷（1 小時後 reconcile 再試）；
        // channel.cheer 需 bits:read，外部頻道 403 是常態，不可標記整個
        // 頻道，否則同批其他 topic 的補訂會被跳過且 pending 被丟棄
        if (topic === "channel.cheer") {
          this.cheerForbiddenAt.set(broadcasterId, Date.now());
          this.addPendingTopic(broadcasterId, topic);
        } else if (topic) {
          this.revokedChannels.set(broadcasterId, Date.now());
          // 同時放進 pending，標記過期後 reconcile 才會補訂該 topic
          // （頻道已在 subscribedChannels，否則兩個迴圈都跳過）
          this.addPendingTopic(broadcasterId, topic);
        }
        return;
      }
      // 409 可能是舊訂閱刪除未完成就重建的競態，排延遲補訂確認；
      // 走下方共用計數上限（24 小時 5 次），持續 409 不無限每分鐘迴圈
      if (!topic) return;
      const retryKey = `${broadcasterId}:${topic}`;
      // 順手修剪逾 24 小時窗的計數，避免頻道流動下 Map 只增不刪
      for (const [key, entry] of this.createFailureRetries) {
        if (Date.now() - entry.lastAt >= 24 * 60 * 60 * 1000) {
          this.createFailureRetries.delete(key);
        }
      }
      // 次數以 24 小時窗計，成功補訂後隔天再失敗
      // 不會被一輩子累計的上限擋下
      const prev = this.createFailureRetries.get(retryKey);
      const attempts = prev && Date.now() - prev.lastAt < 24 * 60 * 60 * 1000 ? prev.count + 1 : 1;
      this.createFailureRetries.set(retryKey, { count: attempts, lastAt: Date.now() });
      this.addPendingTopic(broadcasterId, topic);
      // 達上限不放棄，保留 pending 由 30 分鐘 reconcile 低頻重試；
      // 未達上限才排 60 秒快速補訂
      if (attempts > 5) {
        // YM：上限 log 只在跨過上限那次記（attempts===6），之後每輪
        // 週期重試失敗已有上方建立失敗 error，不再雙倍灌 log
        if (attempts === 6) {
          logger.error(
            "TwurpleEventSub",
            `訂閱建立補訂已達快速上限，改週期重試：${hashLogId(broadcasterId)} ${topic}`
          );
        }
        return;
      }
      this.scheduleRevokeReconcile();
    });
  }

  /**
   * 定期對帳。補上新監控/被撤銷後可重訂的頻道，
   * 移除已不監控頻道的訂閱（webhook 有 max_total_cost 上限，只增不減
   * 會用完額度）。
   */
  public reconcileSubscriptions(): Promise<void> {
    if (!this.middleware || !this.isInitialized) return Promise.resolve();
    // 防重入。執行中再被呼叫只標記補跑，避免並行查詢
    // 與重複訂閱；補跑確保執行中才進來的撤銷不會等到下一個 30 分鐘週期。
    if (this.reconcilePromise) {
      this.reconcileRerunRequested = true;
      return this.reconcilePromise;
    }
    this.reconcilePromise = (async () => {
      try {
        do {
          this.reconcileRerunRequested = false;
          await this.runReconcile();
        } while (this.reconcileRerunRequested);
      } finally {
        this.reconcilePromise = null;
      }
    })();
    return this.reconcilePromise;
  }

  /**
   * 對帳原本只看本機狀態。callback 不通期間 Twitch 以
   * notification_failures_exceeded 撤銷訂閱、撤銷通知也送不進來時，
   * 本機物件仍帶 _twitchSubscriptionData，reconcile 永遠判定正常，
   * cheer Bits 永久漏記到重啟為止。這裡分頁抓遠端訂閱比對：本機認為
   * 存活（有 _twitchSubscriptionData、建立逾 10 分鐘避開建立中競態）
   * 但遠端缺少或狀態非 enabled/pending 的 topic，移除本機物件、清
   * Twurple _twitchSubscriptions 舊快取（不清的話重訂會 resume 死訂閱
   * 不打 API），排入 pendingTopicResubscribe 由既有流程補訂（撤銷/
   * cheer 403 守衛照常適用）。抓取失敗只跳過本輪比對，不可當全部遺失。
   */
  private async detectRemoteMissingSubscriptions(monitored: Set<string>): Promise<void> {
    if (!this.apiClient || !this.callbackUrlPrefix) return;
    const apiClient = this.apiClient as ApiClientWithEventSub;
    const fetchStartedAt = Date.now();
    const remote = await this.fetchRemoteSubscriptions(apiClient);
    // 抓取失敗（null）跳過本輪比對；遠端回空陣列是「全部遺失」，
    // 不可與失敗混為一談。
    if (remote === null) return;
    const { healthyById, brokenRows } = indexRemoteSubscriptions(remote, this.callbackUrlPrefix);
    // YM：adopt 須同步在 sweep/job 刪除的 await 之前，期間收到撤銷
    // 時舊快照不可再蓋回快取（見 adoptHealthyRemoteSubscriptions）
    this.adoptHealthyRemoteSubscriptions(healthyById, monitored, fetchStartedAt);
    // WL（ARC-3）：job 模式不再訂 channel.update，遠端既有訂閱（舊版
    // 建立、重啟後本地無物件）主動刪，釋放 cost quota；本地物件一併
    // stop，避免下方遺失比對把它排入 pending 補訂。
    if (!EVENTSUB_WRITES_SESSION) {
      await this.deleteJobModeChannelUpdateSubscriptions(apiClient, healthyById, monitored);
    }
    const failedBrokenIds = await this.sweepBrokenRemoteSubscriptions(
      apiClient,
      brokenRows,
      healthyById,
      monitored
    );
    for (const twitchChannelId of monitored) {
      if (!this.subscribedChannels.has(twitchChannelId)) continue;
      this.queueMissingRemoteTopics(twitchChannelId, healthyById, failedBrokenIds);
    }
  }

  // YM：遠端健康列 adopt。本地 entry 無 _twitchSubscriptionData 但
  // 遠端已有 enabled 列時（建立 POST 成功但回應遺失、死列覆蓋 resume
  // 快取、健康列晚於 markAsReady 出現等），重建只會 409 且
  // queueMissing 跳過無 data entry，永不收斂。把健康列填入 Twurple
  // _twitchSubscriptions 快取（start(resumeFrom) 的來源），移除無
  // data 的本地 entry 並排 pending，本輪 processPending 重建時
  // Twurple 直接 resume 不打 POST。不直接寫 entry 的私有欄位：
  // 私有成員改版時退回 409 現狀，不會誤判存活靜默漏訂；移除 entry
  // 不呼叫 stop，避免 stop 的非同步刪除清掉剛填的快取。
  // 只收 enabled（pending 是短暫狀態，下輪變 enabled 或壞列）、
  // 監控頻道、condition 相符、非 job 模式 channel.update（該列由
  // deleteJobMode 刪）、抓取期間未被撤銷、刪除未進行中者。
  // 建立失敗計數不在 adopt 當下重置（adopt 未生效時 5 次上限不可
  // 失效），等後續輪次 entry 有 data 且遠端健康才清。
  private adoptHealthyRemoteSubscriptions(
    healthyById: Map<string, EventSubSubscription>,
    monitored: Set<string>,
    fetchStartedAt: number
  ): void {
    if (!this.callbackUrlPrefix) return;
    // 抓取開始前的撤銷記錄已反映在快照中，修剪避免 Map 只增不刪
    for (const [id, at] of this.revokedRemoteAt) {
      if (at < fetchStartedAt) this.revokedRemoteAt.delete(id);
    }
    const cache = (
      this.middleware as { _twitchSubscriptions?: Map<string, EventSubSubscription> } | null
    )?._twitchSubscriptions;
    for (const [remoteId, remoteSub] of healthyById) {
      const twitchChannelId = remoteId.split(".").pop() ?? "";
      if (
        !this.isAdoptableRemoteRow(remoteId, remoteSub, twitchChannelId, monitored, fetchStartedAt)
      )
        continue;
      const topic = remoteId.slice(0, remoteId.length - twitchChannelId.length - 1);
      const entryTopic = topic === "channel.update.v2" ? "channel.update" : topic;
      const entries = this.subscriptionObjects.get(twitchChannelId) ?? [];
      const entry = entries.find((e) => e.topic === entryTopic);
      const entryHasData =
        entry !== undefined &&
        (entry.subscription as { _twitchSubscriptionData?: unknown })._twitchSubscriptionData !==
          undefined;
      if (entryHasData) {
        // 已存活且遠端健康，先前建立失敗計數可清（topic 與 v2 兩種 key）
        this.createFailureRetries.delete(`${twitchChannelId}:${topic}`);
        this.createFailureRetries.delete(`${twitchChannelId}:${entryTopic}`);
        continue;
      }
      try {
        if (cache instanceof Map) cache.set(remoteId, remoteSub);
      } catch {
        // 私有欄位改版時忽略；補訂 409 仍有既有重試路徑
      }
      // 建立未滿 30 秒的 entry 可能 POST 還在進行中（成功後 data
      // 才寫入），只填快取不移除，避免剛重建就被 adopt 反覆 churn；
      // 真的 409 時 60 秒補訂輪次 entry 已滿 30 秒，照常 adopt。
      if (entry && Date.now() - entry.createdAt >= 30_000) {
        const kept = entries.filter((e) => e !== entry);
        if (kept.length > 0) this.subscriptionObjects.set(twitchChannelId, kept);
        else this.subscriptionObjects.delete(twitchChannelId);
        this.addPendingTopic(twitchChannelId, entryTopic);
        logger.info(
          "TwurpleEventSub",
          `遠端已有健康訂閱，adopt 取代本地無 data entry：${entryTopic} ${hashLogId(twitchChannelId)}`
        );
      }
    }
  }

  // YM：健康列是否可 adopt（條件見 adoptHealthyRemoteSubscriptions）
  private isAdoptableRemoteRow(
    remoteId: string,
    remoteSub: EventSubSubscription,
    twitchChannelId: string,
    monitored: Set<string>,
    fetchStartedAt: number
  ): boolean {
    if (remoteSub.status !== "enabled") return false;
    if (!monitored.has(twitchChannelId)) return false;
    if (!EVENTSUB_WRITES_SESSION && remoteId.startsWith("channel.update.")) return false;
    if (!this.callbackUrlPrefix) return false;
    if (!isOwnSubscriptionRow(remoteSub, this.callbackUrlPrefix, twitchChannelId)) return false;
    if ((this.revokedRemoteAt.get(remoteId) ?? 0) >= fetchStartedAt) return false;
    return !this.inFlightDeleteIds.has(remoteSub.id);
  }

  // YM：遠端呼叫 30 秒逾時（比照 YA 列表查詢）。逾時不代表操作
  // 失敗（刪除可能仍在背景完成），呼叫端既有失敗語意照走，下輪
  // 遠端列已消失或 404 自然收斂。本輪逾時達 3 次熔斷，後續呼叫
  // 直接拋錯不打 API，避免大量壞列逐筆各等 30 秒拖住 reconcile
  // （防重入下後續 reconcile 全被擋）。Promise.race 已掛 rejection
  // 處理，底層晚到 rejection 不會 unhandled。
  private async callRemoteWithTimeout<T>(operation: () => Promise<T>, label: string): Promise<T> {
    if (this.remoteTimeoutsThisReconcile >= 3) {
      throw Object.assign(new Error(`${label} skipped: remote timeout circuit open`), {
        code: "EVENTSUB_REMOTE_CIRCUIT_OPEN",
      });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      // return await 不可省：少了 await，finally 會立刻清掉 timer
      // 使逾時失效，catch 也接不到 rejection。
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Object.assign(new Error(`${label} timed out`), {
                  code: "EVENTSUB_REMOTE_TIMEOUT",
                })
              ),
            30_000
          );
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if ((error as { code?: string })?.code === "EVENTSUB_REMOTE_TIMEOUT") {
        this.remoteTimeoutsThisReconcile += 1;
        if (this.remoteTimeoutsThisReconcile === 3) {
          logger.warn(
            "TwurpleEventSub",
            "遠端呼叫本輪已逾時 3 次，熔斷後續遠端呼叫，下輪 reconcile 再試"
          );
        }
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // YM：刪除遠端訂閱（30 秒逾時+熔斷）。進行中 id 記錄供 adopt
  // 跳過；逾時後底層完成才移除記錄。
  private async deleteRemoteSubscription(
    apiClient: ApiClientWithEventSub,
    id: string
  ): Promise<void> {
    return this.callRemoteWithTimeout(() => {
      this.inFlightDeleteIds.add(id);
      const deletion = apiClient.eventSub.deleteSubscription(id);
      const clear = (): void => {
        this.inFlightDeleteIds.delete(id);
      };
      deletion.then(clear, clear);
      return deletion;
    }, "deleteSubscription");
  }

  // XF：分頁抓遠端訂閱，30 秒逾時。失敗回 null（呼叫端跳過本輪比對，
  // 不可當全部遺失）。
  private async fetchRemoteSubscriptions(
    apiClient: ApiClientWithEventSub
  ): Promise<EventSubSubscription[] | null> {
    try {
      return await this.callRemoteWithTimeout(
        () =>
          apiClient.eventSub.getSubscriptionsPaginated
            ? apiClient.eventSub.getSubscriptionsPaginated().getAll()
            : apiClient.eventSub.getSubscriptions().then((r) => r.data),
        "getSubscriptions"
      );
    } catch (error) {
      logger.warn("TwurpleEventSub", "遠端訂閱比對抓取失敗，跳過本輪", error);
      return null;
    }
  }

  // XF：job 模式刪除遠端既有 channel.update 訂閱（WL）。只處理健康
  // 列，壞狀態列由 sweepBrokenRemoteSubscriptions 刪，避免同輪刪兩次。
  // 刪除成功才從 healthyById 移除並 stop 本地物件；失敗保留健康索引
  // （queueMissing 視存活不排 pending），下輪 reconcile 再試。
  private async deleteJobModeChannelUpdateSubscriptions(
    apiClient: ApiClientWithEventSub,
    healthyById: Map<string, EventSubSubscription>,
    monitored: Set<string>
  ): Promise<void> {
    for (const [remoteId, remoteSub] of Array.from(healthyById)) {
      if (!remoteId.startsWith("channel.update.")) continue;
      const twitchChannelId = remoteId.split(".").pop() ?? "";
      if (!monitored.has(twitchChannelId)) continue;
      try {
        await this.deleteRemoteSubscription(apiClient, remoteSub.id);
        healthyById.delete(remoteId);
        this.stopSubscriptions(twitchChannelId, new Set(["channel.update"]));
        this.dropTwurpleSubscription(remoteId);
        logger.info(
          "TwurpleEventSub",
          `job 模式刪除既有 channel.update 訂閱：${hashLogId(twitchChannelId)}`
        );
      } catch {
        // 刪除失敗下輪 reconcile 再試，不擋本輪其他比對
      }
    }
  }

  // YH：刪除監控頻道的遠端壞狀態列（notification_failures_exceeded /
  // webhook_callback_verification_failed / authorization_revoked 等
  // 終態）。Twurple 收到 revocation 只清本地快取、不打
  // deleteSubscription，壞列遠端留存（其 start(resumeFrom) 對壞列
  // 先 delete 再重建即為此故）；不刪則重建可能 409。原 queueMissing
  // 只迭代本地 entry，onRevoke 已先移除 entry、或 409 後新 entry 無
  // _twitchSubscriptionData 時壞列永不刪——改以遠端列為準 sweep，
  // 與本地 entry 無關。回傳本輪刪除失敗（非 404）的 remoteId 集合，
  // queueMissing 對其保留本地 entry 下輪重試（YA 語意）。
  // 未監控頻道的列不在此刪：停機期間停止監控的孤兒清理頻率屬產品
  // 決策，且 monitored 清單異常（空/錯 DB）時全刪前綴風險過大。
  private async sweepBrokenRemoteSubscriptions(
    apiClient: ApiClientWithEventSub,
    brokenRows: Array<{ remoteId: string; sub: EventSubSubscription }>,
    healthyById: Map<string, EventSubSubscription>,
    monitored: Set<string>
  ): Promise<Set<string>> {
    const failedIds = new Set<string>();
    let failures = 0;
    let firstError: unknown;
    for (const { remoteId, sub } of brokenRows) {
      const twitchChannelId = remoteId.split(".").pop() ?? "";
      if (!monitored.has(twitchChannelId)) continue;
      try {
        await this.deleteRemoteSubscription(apiClient, sub.id);
      } catch (error) {
        const status =
          (error as { statusCode?: number; status?: number })?.statusCode ??
          (error as { status?: number })?.status;
        if (status !== 404) {
          failedIds.add(remoteId);
          failures += 1;
          firstError ??= error;
          continue;
        }
        // 404 代表已被 Twitch 清掉，視同刪除成功
      }
      // 同後綴另有健康列時不可清 Twurple 快取（快取指向健康列）
      if (!healthyById.has(remoteId)) {
        try {
          this.dropTwurpleSubscription(remoteId);
        } catch {
          // 私有 API 不存在或改版時忽略；補訂 409 仍有既有重試路徑
        }
      }
      // 壞列已清，重置建立失敗計數，否則先前 409 累計達上限後
      // 下次暫時性失敗失去 60 秒快速補訂
      const topic = remoteId.slice(0, remoteId.length - twitchChannelId.length - 1);
      this.createFailureRetries.delete(`${twitchChannelId}:${topic}`);
    }
    if (failures > 0) {
      // callback 中斷後壞列可能一次上千，彙總一筆避免淹沒 log
      logger.warn(
        "TwurpleEventSub",
        `遠端壞訂閱刪除失敗 ${failures} 筆，下輪 reconcile 重試`,
        firstError
      );
    }
    return failedIds;
  }

  // XF：單一頻道本機認為存活、但遠端無健康列的 topic，移除本機
  // 物件、清 Twurple 舊快取，排入 pending 補訂。壞列刪除由 sweep
  // 負責；本輪刪除失敗者保留本地 entry（YA：移除後新 entry 無
  // _twitchSubscriptionData、壞列永不再刪且重建反覆 409）。
  private queueMissingRemoteTopics(
    twitchChannelId: string,
    healthyById: Map<string, EventSubSubscription>,
    failedBrokenIds: Set<string>
  ): void {
    const entries = this.subscriptionObjects.get(twitchChannelId) ?? [];
    for (const entry of [...entries]) {
      const sub = entry.subscription as { _twitchSubscriptionData?: unknown };
      if (sub._twitchSubscriptionData === undefined) continue;
      if (Date.now() - entry.createdAt < 10 * 60 * 1000) continue;
      const remoteId =
        entry.topic === "channel.update"
          ? `channel.update.v2.${twitchChannelId}`
          : `${entry.topic}.${twitchChannelId}`;
      if (healthyById.has(remoteId)) continue;
      if (failedBrokenIds.has(remoteId)) continue;
      logger.warn(
        "TwurpleEventSub",
        `遠端訂閱遺失或失效，排補訂：${entry.topic} ${hashLogId(twitchChannelId)}`
      );
      // 重讀 Map 再 filter：同頻道多個 topic 遺失時，用迴圈前的
      // entries 會把先移除的 entry 寫回、被誤判存活永不補訂。
      const kept = (this.subscriptionObjects.get(twitchChannelId) ?? []).filter((e) => e !== entry);
      if (kept.length > 0) this.subscriptionObjects.set(twitchChannelId, kept);
      else this.subscriptionObjects.delete(twitchChannelId);
      try {
        this.dropTwurpleSubscription(remoteId);
      } catch {
        // 私有 API 不存在或改版時忽略；補訂 409 仍有既有重試路徑
      }
      this.addPendingTopic(twitchChannelId, entry.topic);
    }
  }

  private async runReconcile(): Promise<void> {
    // YM：遠端逾時熔斷以每輪 reconcile 為單位重置
    this.remoteTimeoutsThisReconcile = 0;
    try {
      const channels = await this.fetchMonitoredChannels();
      const monitored = new Set(channels.map((c) => c.twitchChannelId));
      const channelById = new Map(channels.map((c) => [c.twitchChannelId, c]));
      // 先比對遠端訂閱，漏收撤銷通知的 topic 排入 pending 本輪補訂
      await this.detectRemoteMissingSubscriptions(monitored);
      await this.processPendingTopicResubscribes(monitored, channelById);
      await this.processMonitoredChannelSubscriptions(channels);
      // 撤銷頻道已移出 subscribedChannels 但其他 topic 訂閱還活著，
      // 取消監控時以 subscriptionObjects 的 key 一併清理，避免佔額度；
      // YH：上輪退訂未完成者（pendingUnsubscribeChannels）一併重試，
      // 已恢復監控者移除待退訂標記（訂閱由上方流程維持/補訂）
      for (const twitchChannelId of new Set([
        ...this.subscribedChannels,
        ...this.subscriptionObjects.keys(),
        ...this.pendingUnsubscribeChannels,
      ])) {
        if (monitored.has(twitchChannelId)) {
          this.pendingUnsubscribeChannels.delete(twitchChannelId);
        } else {
          await this.unsubscribeFromChannel(twitchChannelId);
        }
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "訂閱 reconcile 失敗", error);
    }
  }

  // YM：pending 中建立失敗達快速上限且距上次失敗未滿一個
  // reconcile 週期的 topic（本輪跳過、保留 pending）
  private cappedPendingTopics(twitchChannelId: string, topics: Set<string>): Set<string> {
    const throttled = new Set<string>();
    for (const topic of topics) {
      const failure =
        this.createFailureRetries.get(`${twitchChannelId}:${topic}`) ??
        (topic === "channel.update"
          ? this.createFailureRetries.get(`${twitchChannelId}:channel.update.v2`)
          : undefined);
      if (
        failure &&
        failure.count > 5 &&
        Date.now() - failure.lastAt < readEnv("EVENTSUB_RECONCILE_INTERVAL_MS")
      ) {
        throttled.add(topic);
      }
    }
    return throttled;
  }

  // XF：pending topic 補訂迴圈（原 runReconcile 前段，整段搬移）。
  private async processPendingTopicResubscribes(
    monitored: Set<string>,
    channelById: Map<string, MonitoredChannelRow>
  ): Promise<void> {
    for (const [twitchChannelId, pendingTopics] of Array.from(this.pendingTopicResubscribe)) {
      if (!monitored.has(twitchChannelId)) {
        this.pendingTopicResubscribe.delete(twitchChannelId);
        this.cheerForbiddenAt.delete(twitchChannelId);
        continue;
      }
      // 撤銷標記未過期時保留 pending，過期後 reconcile 再補訂，不丟棄
      if (this.isRevokedChannel(twitchChannelId)) continue;
      const channel = channelById.get(twitchChannelId);
      const cheerAuthorized = channel ? hasCheerAuthorization(channel) : false;
      // 已無 bits:read 授權證據的 cheer pending 直接丟棄，不再
      // 每小時重打必定 403 的訂閱；日後登入授權由
      // processMonitoredChannelSubscriptions 補訂。
      const topics = new Set(pendingTopics);
      if (!cheerAuthorized) topics.delete("channel.cheer");
      if (topics.size === 0) {
        this.pendingTopicResubscribe.delete(twitchChannelId);
        this.cheerForbiddenAt.delete(twitchChannelId);
        continue;
      }
      // cheer 403 後 1 小時內不重試（保留 pending）
      const cheerAt = this.cheerForbiddenAt.get(twitchChannelId);
      if (
        cheerAt &&
        Date.now() - cheerAt < 60 * 60 * 1000 &&
        topics.size === 1 &&
        topics.has("channel.cheer")
      ) {
        continue;
      }
      if (cheerAt && Date.now() - cheerAt >= 60 * 60 * 1000) {
        this.cheerForbiddenAt.delete(twitchChannelId);
      }
      // YM：建立失敗達快速上限（>5）的 topic 只准週期重試。其他頻道
      // 觸發的 60 秒 reconcile 不可連帶重打已達上限者（節流漏口），
      // 距上次失敗未滿一個 reconcile 週期者保留 pending 跳過本輪。
      // 頻道不在 subscribedChannels 時走全量補訂，不在此節流。
      if (this.subscribedChannels.has(twitchChannelId)) {
        const throttled = this.cappedPendingTopics(twitchChannelId, topics);
        if (throttled.size > 0) {
          for (const topic of throttled) topics.delete(topic);
          this.pendingTopicResubscribe.set(twitchChannelId, throttled);
          if (topics.size === 0) continue;
        } else {
          this.pendingTopicResubscribe.delete(twitchChannelId);
        }
      } else {
        this.pendingTopicResubscribe.delete(twitchChannelId);
      }
      // 頻道不在 subscribedChannels 時走全量補訂，不只補 pending topic
      if (this.subscribedChannels.has(twitchChannelId)) {
        await this.subscribeToChannel(twitchChannelId, undefined, topics, cheerAuthorized);
      } else {
        await this.subscribeToChannel(
          twitchChannelId,
          channel?.channelName,
          undefined,
          cheerAuthorized
        );
      }
    }
  }

  // XF：監控頻道訂閱迴圈（原 runReconcile 後段，整段搬移）。
  private async processMonitoredChannelSubscriptions(
    channels: MonitoredChannelRow[]
  ): Promise<void> {
    for (const channel of channels) {
      const cheerAuthorized = hasCheerAuthorization(channel);
      if (
        !this.subscribedChannels.has(channel.twitchChannelId) &&
        !this.isRevokedChannel(channel.twitchChannelId)
      ) {
        await this.subscribeToChannel(
          channel.twitchChannelId,
          channel.channelName,
          undefined,
          cheerAuthorized
        );
      } else if (
        // 啟動時未授權、之後登入授權的頻道，核心 topic 已訂閱但
        // 從未建立 cheer 物件；reconcile 在此補訂，不必等重啟。已有
        // cheer 物件或 pending 者走既有補訂路徑，不在此重複建立。
        cheerAuthorized &&
        this.subscribedChannels.has(channel.twitchChannelId) &&
        !this.isRevokedChannel(channel.twitchChannelId) &&
        !this.pendingTopicResubscribe.get(channel.twitchChannelId)?.has("channel.cheer") &&
        !(this.subscriptionObjects.get(channel.twitchChannelId) ?? []).some(
          (entry) => entry.topic === "channel.cheer"
        )
      ) {
        const cheerAt = this.cheerForbiddenAt.get(channel.twitchChannelId);
        if (!cheerAt || Date.now() - cheerAt >= 60 * 60 * 1000) {
          await this.subscribeToChannel(
            channel.twitchChannelId,
            channel.channelName,
            new Set(["channel.cheer"]),
            true
          );
        }
      }
    }
  }

  /**
   * 為所有被監控的頻道訂閱事件
   */
  private async subscribeToMonitoredChannels(): Promise<void> {
    if (!this.middleware) {
      logger.error("TwurpleEventSub", "Middleware 尚未初始化");
      return;
    }

    try {
      // 獲取所有需要監控的頻道
      const channels = await this.fetchMonitoredChannels();

      logger.info("TwurpleEventSub", `發現 ${channels.length} 個需要監控的頻道`);

      for (const channel of channels) {
        await this.subscribeToChannel(
          channel.twitchChannelId,
          channel.channelName,
          undefined,
          hasCheerAuthorization(channel)
        );
      }

      logger.info("TwurpleEventSub", "所有監控頻道訂閱完成");
    } catch (error) {
      logger.error("TwurpleEventSub", "頻道訂閱發生錯誤", error);
      // YZ：啟動訂閱失敗（尤其 fetchMonitoredChannels 逾時）時
      // initialize 仍算成功、health 不降級，原本要等 reconcile
      // 週期（預設 30 分鐘）才補訂；開關台有輪詢備援、cheer 沒有，
      // 期間 Bits 會永久漏記。排 60 秒後 reconcile 補訂（屆時
      // isInitialized 已 true，不會空轉）。
      this.scheduleRevokeReconcile();
    }
  }

  /**
   * 訂閱單一頻道的事件
   */
  public async subscribeToChannel(
    twitchChannelId: string,
    channelName?: string,
    onlyTopics?: Set<string>,
    // cheer 是否有 bits:read 授權證據。啟動/reconcile 一律傳 DB 判定；
    // 未傳維持舊行為（明確指定 topic 的呼叫端自行負責）。
    cheerAuthorized: boolean = true
  ): Promise<void> {
    if (!this.middleware) {
      logger.error("TwurpleEventSub", "Cannot subscribe: middleware not initialized");
      return;
    }

    if (this.isRevokedChannel(twitchChannelId)) {
      return;
    }
    // 避免重複訂閱（只重建被撤銷 topic 時不跳過）
    if (!onlyTopics && this.subscribedChannels.has(twitchChannelId)) {
      logger.info("TwurpleEventSub", `Already subscribed to ${channelName || twitchChannelId}`);
      return;
    }

    const displayName = channelName || twitchChannelId;

    try {
      const requestedTopics = this.buildRequestedTopics(onlyTopics, cheerAuthorized);
      // 過濾後為空（如只要求 channel.update）直接 return：落到下方
      // effectiveTopics 空集合路徑會誤標已訂閱，之後不再補訂核心 topic。
      if (requestedTopics.size === 0) {
        return;
      }
      // Twitch 端還活著的訂閱（物件有 _twitchSubscriptionData）不要
      // stop 後重建——Twurple stop 的刪除是非同步未 await，與建立並行
      // 會 409 後被刪除完成蓋掉、永久漏訂。只重建確定失效的 topic。
      const aliveTopics = this.computeAliveTopics(twitchChannelId);
      const effectiveTopics = new Set(
        Array.from(requestedTopics).filter(
          (topic) =>
            !aliveTopics.has(topic) &&
            !(topic === "channel.update.v2" && aliveTopics.has("channel.update"))
        )
      );
      if (effectiveTopics.size === 0) {
        this.subscribedChannels.add(twitchChannelId);
        return;
      }
      // 後續建立判斷改看 effectiveTopics；onlyTopics 賦值保留給 catch
      // 把 effectiveTopics 放回 pending（此賦值前拋錯時 catch 用原參數）。
      // 此後 onlyTopics 必為非空 Set，條件直接看 effectiveTopics。
      onlyTopics = effectiveTopics;

      // 重訂前先 stop 並移除同 topic 的舊物件，避免 Twurple
      // 重複訂閱與 subscriptionObjects 只增不減。
      this.stopSubscriptions(twitchChannelId, effectiveTopics);

      await this.createTopicSubscriptions(twitchChannelId, displayName, effectiveTopics);

      this.subscribedChannels.add(twitchChannelId);
      // logger.info("TwurpleEventSub", `✅ Subscribed to: ${displayName}`);
    } catch (error) {
      // 不記 displayName 明文，改記 hashLogId。
      logger.error(
        "TwurpleEventSub",
        `Failed to subscribe to channel=${hashLogId(twitchChannelId)}`,
        error
      );
      // 補訂同步拋錯時把 onlyTopics 放回 pending，避免永久漏訂
      if (onlyTopics && onlyTopics.size > 0) {
        for (const topic of onlyTopics) this.addPendingTopic(twitchChannelId, topic);
      }
    }
  }

  // XF：本次要訂的 topic（未指定為全部四個），套用 cheer 授權與
  // job 模式過濾。
  private buildRequestedTopics(
    onlyTopics: Set<string> | undefined,
    cheerAuthorized: boolean
  ): Set<string> {
    const requestedTopics = onlyTopics
      ? new Set(onlyTopics)
      : new Set(["stream.online", "stream.offline", "channel.update", "channel.cheer"]);
    // 無 bits:read 授權證據不訂 cheer，避免必定 403 的無效呼叫
    if (!cheerAuthorized) requestedTopics.delete("channel.cheer");
    // WL（ARC-3）：job 模式 handleChannelUpdate 直接 return，訂
    // channel.update 純浪費 Twitch cost quota。連 onlyTopics/pending
    // 補訂一併擋，legacy 殘留不重建無用訂閱；遠端既有訂閱由
    // detectRemoteMissingSubscriptions 清理。
    if (!EVENTSUB_WRITES_SESSION) {
      requestedTopics.delete("channel.update");
      requestedTopics.delete("channel.update.v2");
    }
    return requestedTopics;
  }

  // XF：Twitch 端還活著的 topic（物件有 _twitchSubscriptionData）。
  private computeAliveTopics(twitchChannelId: string): Set<string> {
    return new Set(
      (this.subscriptionObjects.get(twitchChannelId) ?? [])
        .filter((entry) => {
          const sub = entry.subscription as {
            _twitchSubscriptionData?: unknown;
            verified?: boolean;
          };
          if (sub._twitchSubscriptionData === undefined) return false;
          // challenge 失敗的訂閱 verified=false，超過5分鐘仍未驗證視為失效重建
          if (sub.verified === false && Date.now() - entry.createdAt > 5 * 60 * 1000) return false;
          return true;
        })
        .map((entry) => entry.topic)
    );
  }

  // XF：逐 topic 建立訂閱（online→offline→update→cheer，sequential
  // await）。cheer 缺 bits:read 的失敗內層吞掉；其他 topic 拋錯由
  // subscribeToChannel 的 catch 放回 pending。
  private async createTopicSubscriptions(
    twitchChannelId: string,
    displayName: string,
    effectiveTopics: Set<string>
  ): Promise<void> {
    const middleware = this.middleware as EventSubListenerMiddleware;

    // 訂閱 stream.online 事件
    if (effectiveTopics.has("stream.online"))
      this.rememberSubscription(
        twitchChannelId,
        "stream.online",
        await middleware.onStreamOnline(twitchChannelId, async (event: StreamOnlineEvent) => {
          // 不記 broadcasterDisplayName 明文，改記 hashLogId(broadcasterId)
          logger.info("TwurpleEventSub", `🟢 STREAM ONLINE: ${hashLogId(event.broadcasterId)}`);
          await this.handleStreamOnline(event.broadcasterId, {
            displayName: event.broadcasterDisplayName,
            startedAt: event.startDate,
          });
        })
      );

    // 訂閱 stream.offline 事件
    if (effectiveTopics.has("stream.offline"))
      this.rememberSubscription(
        twitchChannelId,
        "stream.offline",
        await middleware.onStreamOffline(twitchChannelId, async (event: StreamOfflineEvent) => {
          // 不記 broadcasterDisplayName 明文，改記 hashLogId(broadcasterId)
          logger.info("TwurpleEventSub", `🔴 STREAM OFFLINE: ${hashLogId(event.broadcasterId)}`);
          await this.handleStreamOffline(event.broadcasterId);
        })
      );

    // 訂閱 channel.update 事件
    if (effectiveTopics.has("channel.update") || effectiveTopics.has("channel.update.v2"))
      this.rememberSubscription(
        twitchChannelId,
        "channel.update",
        await middleware.onChannelUpdate(twitchChannelId, async (event: ChannelUpdateEvent) => {
          // 顯示名稱/標題/分類不進 info log，只記 hashLogId(broadcasterId)
          logger.info("TwurpleEventSub", `📝 CHANNEL UPDATE: ${hashLogId(event.broadcasterId)}`);
          await this.handleChannelUpdate(event.broadcasterId, {
            title: event.streamTitle,
            category: event.categoryName,
          });
        })
      );

    // 訂閱 channel.cheer 事件 (Bits 贊助)
    // 注意：需要 bits:read 權限，僅對有授權的實況主頻道有效
    try {
      if (effectiveTopics.has("channel.cheer"))
        this.rememberSubscription(
          twitchChannelId,
          "channel.cheer",
          await middleware.onChannelCheer(
            twitchChannelId,
            async (event: ChannelCheerEventInput) => {
              // 不在正式 log 記觀眾名稱與頻道（個人行為明細）。
              logger.debug("TwurpleEventSub", `💎 CHEER: ${event.bits} bits`);
              await this.handleChannelCheer(event);
            }
          )
        );
    } catch {
      // bits:read 權限可能不足，忽略此錯誤
      logger.debug(
        "TwurpleEventSub",
        `Skipped cheer subscription for ${displayName} (likely no bits:read permission)`
      );
    }
  }

  /**
   * 處理開台事件
   */
  private async handleStreamOnline(
    twitchChannelId: string,
    data: { displayName: string; startedAt: Date }
  ): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) {
        logger.warn("TwurpleEventSub", `Channel not found: ${hashLogId(twitchChannelId)}`);
        return;
      }

      // cleanup 停用後訂閱仍可能殘留到下次 reconcile，停用頻道的
      // online 事件不可寫回 isLive=true 或建立 session（殭屍直播，且不再被輪詢校正）。
      if (!channel.isMonitored) {
        logger.debug(
          "TwurpleEventSub",
          `stream.online ignored for unmonitored channel=${hashLogId(twitchChannelId)}`
        );
        return;
      }

      if (!EVENTSUB_WRITES_SESSION) {
        // 條件寫入，只在 isLive 仍為 false 時才算本次狀態轉換；
        // count=0 代表 Helix 輪詢已先寫入開台（且已推播），不再推播、不動防抖記錄。
        // 一併要求 isMonitored=true，擋住讀取後才被停用的競態。
        const result = await retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: { id: channel.id, isLive: false, isMonitored: true },
            data: {
              isLive: true,
              currentStreamStartedAt: data.startedAt,
              currentViewerCount: null,
              currentTitle: null,
              currentGameName: null,
            }, // 清上一場殘留，null=尚未取得真實快照
          })
        );
        if (result.count === 0) {
          logger.debug(
            "TwurpleEventSub",
            `stream.online already applied for channel=${hashLogId(twitchChannelId)}`
          );
          return;
        }
      } else {
        let created = false;
        await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_CREATE, async () => {
          // interactive transaction 先條件寫入 channel 列
          // （isMonitored=true 才寫 isLive），拿列鎖並擋住「讀到啟用、接著
          // 被 cleanup 停用」的競態；count=0 代表已被停用，不建 session。
          // 順序不可對調：先寫 channel 列，cleanup 的關 session 語句才看得到
          // 本交易建立的 session（反之 cleanup 先 commit 時本寫入 count=0）。
          created = await retryDatabaseOperation(() =>
            prisma.$transaction(async (tx) => {
              const result = await tx.channel.updateMany({
                where: { id: channel.id, isMonitored: true },
                data: {
                  isLive: true,
                  currentStreamStartedAt: data.startedAt,
                  currentViewerCount: null,
                  currentTitle: null,
                  currentGameName: null,
                }, // TH
              });
              if (result.count === 0) {
                return false;
              }
              // 已有進行中 session 的檢查移到交易內、channel 列鎖之後，
              // shared authority 多實例下不與 Helix job 建出重複 open session
              const existingSession = await tx.streamSession.findFirst({
                where: { channelId: channel.id, endedAt: null },
              });
              if (existingSession) {
                return false;
              }
              await tx.streamSession.create({
                data: {
                  channelId: channel.id,
                  twitchStreamId: `eventsub_${twitchChannelId}_${data.startedAt.getTime()}`,
                  startedAt: data.startedAt,
                  title: "",
                  category: "",
                },
              });
              return true;
            })
          );
        });

        if (!created) {
          logger.debug(
            "TwurpleEventSub",
            `Session already exists for ${hashLogId(twitchChannelId)}`
          );
          return;
        }
      }

      // DB 已轉開台，推播前清追蹤列表快取
      await invalidateViewerChannelsCache(channel.id, channel.streamerId);

      // /EJ：開台已寫入，重置下播記錄；推播前過共用防抖，
      // Helix 已先推過 stream.online 時不重複 toast。
      markStreamOnlineTransition(channel.id);
      // 防抖只擋 toast，不擋狀態。DB 已轉為開台，仍推 stream.online
      // 但帶 notify:false，前端照常套用開台狀態、不跳通知；否則要等 Helix 輪詢才看到開台。
      const notify = shouldEmitStreamOnline(channel.id);
      if (!notify) {
        logger.debug(
          "TwurpleEventSub",
          `stream.online debounced (state only) for channel=${hashLogId(twitchChannelId)}`
        );
      }

      // 推送 WebSocket 事件
      webSocketGateway.broadcastStreamStatus("stream.online", {
        channelId: channel.id,
        channelName: channel.channelName,
        twitchChannelId,
        displayName: data.displayName,
        startedAt: data.startedAt,
        notify,
      });

      // 不記 displayName 明文，改記 hashLogId。
      logger.info(
        "TwurpleEventSub",
        `Stream online: channel=${hashLogId(twitchChannelId)} (WebSocket event sent)`
      );
    } catch (error) {
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle stream.online for channel=${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理關台事件
   */
  private async handleStreamOffline(twitchChannelId: string): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) {
        logger.warn("TwurpleEventSub", `Channel not found: ${hashLogId(twitchChannelId)}`);
        return;
      }

      let durationSeconds = 0;
      let updated = false;
      if (!EVENTSUB_WRITES_SESSION) {
        // 條件寫入，只在 isLive 仍為 true 時才算本次下播；
        // count=0 代表 Helix 已先寫入下播，晚到的 EventSub 不推播也不記寬限期記錄。
        const result = await retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: { id: channel.id, isLive: true },
            data: {
              isLive: false,
              currentViewerCount: 0,
              currentStreamStartedAt: null,
            },
          })
        );
        updated = result.count > 0;
      } else {
        await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, async () => {
          // 使用重試機制找到進行中的 session；查詢與寫入同在閘門內，
          // shared 模式下 job 不會同時切到新場（閘門不可重入，service 不取）
          const openSession = await retryDatabaseOperation<StreamSessionResult | null>(() =>
            prisma.streamSession.findFirst({
              where: {
                channelId: channel.id,
                endedAt: null,
              },
              orderBy: { startedAt: "desc" },
            })
          );

          if (!openSession) {
            return;
          }

          // 結束語意集中 stream-session.service（WL）。offline 是即時
          // 事件：channel 目前場次與 session 同場（startedAt 差 60 秒內）
          // 時信任事件時刻，不因 metrics 停採低估；不符/null 代表孤兒
          // 場次，套 lastMetric 上限防灌大。endedAt 先固定，重試不漂移；
          // 前次重試其實已 commit 時 service 回既有值，照常算 updated。
          const eventAt = new Date();
          const sameStream =
            channel.currentStreamStartedAt != null &&
            Math.abs(channel.currentStreamStartedAt.getTime() - openSession.startedAt.getTime()) <=
              60_000;
          const result = await retryDatabaseOperation(() =>
            endStreamSession({
              session: openSession,
              endedAtOverride: eventAt,
              trustRequestedEndedAt: sameStream,
              resetChannelLive: true,
            })
          );
          durationSeconds = result.durationSeconds;
          updated = true;
        });
      }

      if (!updated) {
        logger.debug("TwurpleEventSub", `No open session found for ${channel.channelName}`);
        return;
      }

      // DB 已轉下播就清追蹤列表快取，必須在停用頻道
      // 靜默 return 與防抖 return 之前，否則這兩條路徑不清、狀態來回跳
      await invalidateViewerChannelsCache(channel.id, channel.streamerId);

      // 停用頻道的 offline 寫入照常（校正殭屍 isLive、關漏網
      // session），但不推播、不記防抖、更不記 EventSub 下播時間——寬限窗口會
      // 壓掉頻道重新啟用後 EC 的首查開台發現。
      if (!channel.isMonitored) {
        logger.debug(
          "TwurpleEventSub",
          `stream.offline applied silently for unmonitored channel=${hashLogId(twitchChannelId)}`
        );
        return;
      }

      // 推播前過共用防抖；Helix 窗口內已推過下播 → 這是晚到事件，
      // 不重複推播，也不記 EventSub 下播時間（避免擋掉寬限窗口內真正的重新開台）。
      if (!shouldEmitStreamOffline(channel.id)) {
        logger.debug("TwurpleEventSub", `stream.offline debounced for ${channel.channelName}`);
        return;
      }
      // 記錄下播時間，窗口內 update-live-status 忽略 Helix 過時的開台結果
      markEventSubStreamOffline(channel.id);

      // 推送 WebSocket 事件
      webSocketGateway.broadcastStreamStatus("stream.offline", {
        channelId: channel.id,
        channelName: channel.channelName,
        twitchChannelId,
        durationSeconds,
      });

      const durationMinutes = Math.floor(durationSeconds / 60);
      logger.info(
        "TwurpleEventSub",
        `Stream offline: ${channel.channelName}, duration: ${durationMinutes} min (WebSocket event sent)`
      );
    } catch (error) {
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle stream.offline for ${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理頻道更新事件
   */
  private async handleChannelUpdate(
    twitchChannelId: string,
    data: { title: string; category: string }
  ): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) return;

      if (!EVENTSUB_WRITES_SESSION) {
        return;
      }

      let updated = false;
      await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_UPDATE, async () => {
        // 使用重試機制查詢進行中的 session
        const openSession = await retryDatabaseOperation<StreamSessionResult | null>(() =>
          prisma.streamSession.findFirst({
            where: {
              channelId: channel.id,
              endedAt: null,
            },
            orderBy: { startedAt: "desc" },
          })
        );

        if (!openSession) {
          return;
        }

        // 使用重試機制更新 session
        await retryDatabaseOperation(() =>
          prisma.streamSession.update({
            where: { id: openSession.id },
            data: {
              title: data.title,
              category: data.category,
            },
          })
        );
        updated = true;
      });

      if (updated) {
        logger.debug("TwurpleEventSub", `Updated session info for ${channel.channelName}`);
      }
    } catch (error) {
      // 降級為 warning，因為 channel.update 事件失敗不影響核心功能
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle channel.update for ${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理 Bits 贊助事件
   */
  private async handleChannelCheer(event: ChannelCheerEventInput): Promise<void> {
    // cheeredAt 在收到事件時取值，退避補寫不記錯日期
    const cheeredAt = new Date();
    // Twitch 先回 202 才執行 handler，處理失敗不會重送。DB 中斷超過
    // withDbRetry 的約 6 秒時 cheer 原本永久遺失。交易 callback 尚未進入
    // （確定未寫入）的暫時性錯誤退避重試約 2 分鐘；已進入 callback 後的
    // 失敗維持 FS 取捨不重試，避免 COMMIT 結果不明重複計 bits。
    const delaysMs = [1000, 5000, 15000, 30000, 60000];
    let counted = false;
    try {
      for (let attempt = 0; ; attempt++) {
        const state = { txEntered: false };
        try {
          await this.handleChannelCheerOnce(event, cheeredAt, state);
          return;
        } catch (error) {
          if (state.txEntered || !isTransientDbError(error) || attempt >= delaysMs.length) {
            throw error;
          }
          if (!counted) {
            if (this.cheerRetryInFlight >= 500) throw error;
            this.cheerRetryInFlight += 1;
            counted = true;
          }
          logger.warn(
            "TwurpleEventSub",
            `cheer 寫入前遇暫時性 DB 錯誤，${delaysMs[attempt] / 1000} 秒後重試 (${attempt + 1}/${delaysMs.length})`
          );
          await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
        }
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "Error handling channel.cheer", error);
    } finally {
      if (counted) this.cheerRetryInFlight -= 1;
    }
  }

  private async handleChannelCheerOnce(
    event: ChannelCheerEventInput,
    cheeredAt: Date,
    state: { txEntered: boolean }
  ): Promise<void> {
    // 找到對應的實況主
    const streamer = await this.withDbRetry(() =>
      prisma.streamer.findFirst({
        where: { twitchUserId: event.broadcasterId },
      })
    );

    if (!streamer) {
      logger.debug(
        "TwurpleEventSub",
        `Ignoring cheer event: Streamer ${event.broadcasterDisplayName} not found in database`
      );
      return;
    }

    // cheeredDate 直接在 create 寫入（UTC 午夜，與舊
    // UPDATE 的 ::date 語意一致）。舊寫法 create 與 UPDATE 不在同一
    // transaction，UPDATE 失敗或程序中斷會讓 cheeredDate 永久 NULL，
    // 該筆 bits 被收益聚合與 CSV 匯出排除且永不回補。
    const cheeredDate = new Date(
      Date.UTC(cheeredAt.getUTCFullYear(), cheeredAt.getUTCMonth(), cheeredAt.getUTCDate())
    );

    // cheer create 不套 DB 重試。無冪等鍵（Twurple
    // callback 不提供事件 id），INSERT 已 commit 但回應遺失時重試會
    // 重複計入 bits 且永久灌水；單次失敗只漏一筆，收益重算以
    // cheer_events 為準不會放大錯誤。
    // create 必須在 tx 內先鎖 streamer 資格，與刪帳 tx
    // 互斥。否則 findFirst 後刪帳 commit、create 再寫回匿名 streamer 列，
    // 贊助者身分與留言永久殘留（LK 刪不掉事後寫入的列）
    const runCheerTx = () =>
      prisma.$transaction(
        async (tx) => {
          state.txEntered = true; // 進入 callback 後失敗不再重試
          // 暫停收集的觀眾 cheer 不得以實名寫入（設定頁
          // 宣稱暫停全面生效，聊天/觀看路徑都已擋，cheer 是漏網路徑）。
          // 改存匿名、bits 照存，營收總額不受影響。viewer 列 FOR SHARE
          // 與暫停切換（FOR NO KEY UPDATE）及刪帳 UPDATE 互斥；鎖序
          // viewer → streamer 與刪帳 tx 一致，避免死鎖反轉。
          let anonymize = event.isAnonymous;
          if (!anonymize && event.userId) {
            const rows = await tx.$queryRaw<Array<{ collectionPaused: boolean }>>`
              SELECT "collectionPaused" FROM viewers
              WHERE "twitchUserId" = ${event.userId}
              FOR SHARE
            `;
            if (rows[0]?.collectionPaused) {
              anonymize = true;
            }
          }
          if (!(await lockFollowOwnerEligible(tx, streamer.id, "streamer"))) {
            return false;
          }
          await tx.cheerEvent.create({
            data: {
              streamerId: streamer.id,
              twitchUserId: anonymize ? null : event.userId,
              userName: anonymize ? null : event.userDisplayName,
              bits: event.bits,
              message: null, // cheer 留言原文不落地
              isAnonymous: anonymize,
              cheeredAt,
              cheeredDate,
            },
          });
          return true;
        },
        { maxWait: 6000, timeout: 15000 }
      );
    // 取連線逾時發生在 BEGIN 前、確定未寫入，可安全重試（RV 池逾時縮至 4s）
    let saved: boolean;
    for (let attempt = 0; ; attempt++) {
      try {
        saved = await runCheerTx();
        break;
      } catch (error) {
        if (!isPoolAcquireTimeout(error) || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    if (!saved) {
      logger.debug("TwurpleEventSub", "Ignoring cheer event: streamer anonymized");
      return;
    }

    // 不再增量累加 cheer_daily_agg。舊寫法與 revenue 端的
    // 「從 cheer_events 重算覆寫」是兩個寫入者：重算已含這筆、buffer flush
    // 又加一次就重複計數，超出 3 天重算視窗後灌水永久保留。改由 revenue
    // 重算為唯一寫入者（cheer_events 為唯一事實來源）。

    // 不記錄觀眾名稱與頻道（個資），降為 debug 只留 bits
    logger.debug("TwurpleEventSub", `Saved cheer event: ${event.bits} bits`);
  }

  /**
   * 取消訂閱頻道
   */
  private rememberSubscription(
    twitchChannelId: string,
    topic: string,
    subscription: { stop: () => void } | void
  ): void {
    if (!subscription || typeof subscription.stop !== "function") return;
    const list = this.subscriptionObjects.get(twitchChannelId) ?? [];
    list.push({ topic, createdAt: Date.now(), subscription }); // TK
    this.subscriptionObjects.set(twitchChannelId, list);
  }

  /**
   * stop 並移除頻道的 Twurple 訂閱物件；給 topics 時只處理
   * 這些 topic（channel.update.v2 視同 channel.update），其餘保留。
   */
  private stopSubscriptions(twitchChannelId: string, topics?: Set<string>): void {
    const list = this.subscriptionObjects.get(twitchChannelId);
    if (!list) return;
    const matches = (topic: string): boolean =>
      !topics ||
      topics.has(topic) ||
      (topic === "channel.update" && topics.has("channel.update.v2"));
    const kept: typeof list = [];
    for (const entry of list) {
      if (!matches(entry.topic)) {
        kept.push(entry);
        continue;
      }
      try {
        entry.subscription.stop();
      } catch {
        // 已停止的訂閱 stop 可能 throw，忽略
      }
    }
    if (kept.length > 0) {
      this.subscriptionObjects.set(twitchChannelId, kept);
    } else {
      this.subscriptionObjects.delete(twitchChannelId);
    }
  }

  public async unsubscribeFromChannel(twitchChannelId: string): Promise<void> {
    // 先 stop Twurple 物件清內部快取，再用 API 清殘留訂閱。
    this.stopSubscriptions(twitchChannelId);
    if (!this.apiClient) {
      logger.error("TwurpleEventSub", "API client not initialized");
      return;
    }

    let completed = false;
    try {
      // YH：只刪本服務 callback 前綴的列。多環境共用 client ID 時
      // getSubscriptionsForUserPaginated 會回別環境的訂閱，舊寫法不
      // 檢查 callback 就刪；前綴未知（initialize 完成前）fail-closed
      // 跳過遠端刪除（stop 已按 id 刪已知訂閱），不可盲刪。
      if (!this.callbackUrlPrefix) {
        logger.warn(
          "TwurpleEventSub",
          `callback 前綴未知，跳過遠端退訂清理：${hashLogId(twitchChannelId)}`
        );
        return;
      }
      const prefix = this.callbackUrlPrefix;
      const apiClient = this.apiClient as ApiClientWithEventSub;
      // getSubscriptions 只回第一頁，改用 per-user 分頁。
      // YM：列表查詢同樣 30 秒逾時+熔斷，hang 住會拖死 reconcile；
      // 逾時走下方 catch 記入待退訂下輪重試。
      const subs = await this.callRemoteWithTimeout(
        () =>
          apiClient.eventSub.getSubscriptionsForUserPaginated
            ? apiClient.eventSub.getSubscriptionsForUserPaginated(twitchChannelId).getAll()
            : apiClient.eventSub.getSubscriptions().then((r) => r.data),
        "getSubscriptionsForUser"
      );

      completed = true;
      for (const sub of subs) {
        if (!isOwnSubscriptionRow(sub, prefix, twitchChannelId)) continue;
        // YM：刪除成功/404 後清 Twurple 快取該後綴，否則 adopt 填入
        // 的快取殘留，恢復監控時 resume 已刪的死列假存活
        const suffix = (sub._transport?.callback ?? sub.transport?.callback ?? "").slice(
          prefix.length
        );
        try {
          await this.deleteRemoteSubscription(apiClient, sub.id);
          try {
            this.dropTwurpleSubscription(suffix);
          } catch {
            // 私有 API 不存在或改版時忽略
          }
          logger.info(
            "TwurpleEventSub",
            `Unsubscribed: ${sub.type} for ${hashLogId(twitchChannelId)}`
          );
        } catch (deleteError) {
          // stop 已在背景刪除時這裡會 404，忽略。
          // 其他 status（401/429/5xx）代表訂閱可能還留在
          // Twitch 端，不能靜默吞掉；記 WARN 帶 type/status 並計數，
          // 並記入待退訂集合由下輪 reconcile 重試（YH）。
          const status = (deleteError as { statusCode?: unknown } | null)?.statusCode;
          if (status === 404) {
            try {
              this.dropTwurpleSubscription(suffix);
            } catch {
              // 私有 API 不存在或改版時忽略
            }
          } else if (
            (deleteError as { code?: string } | null)?.code === "EVENTSUB_REMOTE_CIRCUIT_OPEN"
          ) {
            // 熔斷未實際嘗試刪除，不計失敗數；剩餘列下輪重試
            completed = false;
            break;
          } else {
            completed = false;
            this.unsubscribeDeleteFailures += 1;
            logger.warn(
              "TwurpleEventSub",
              `Delete subscription failed: type=${sub.type} status=${
                typeof status === "number" ? status : "unknown"
              } channel=${hashLogId(twitchChannelId)} (total failures: ${this.unsubscribeDeleteFailures})`
            );
          }
        }
      }
    } catch (error) {
      // 列表查詢失敗同樣記入待退訂，下輪 reconcile 重試（YH）
      logger.error(
        "TwurpleEventSub",
        `Failed to unsubscribe from ${hashLogId(twitchChannelId)}`,
        error
      );
    } finally {
      this.subscribedChannels.delete(twitchChannelId);
      if (completed) this.pendingUnsubscribeChannels.delete(twitchChannelId);
      else if (this.callbackUrlPrefix) this.pendingUnsubscribeChannels.add(twitchChannelId);
    }
  }

  /**
   * 獲取服務狀態
   */
  public getStatus(): {
    initialized: boolean;
    subscribedChannels: number;
    unsubscribeDeleteFailures: number;
  } {
    return {
      initialized: this.isInitialized,
      subscribedChannels: this.subscribedChannels.size,
      unsubscribeDeleteFailures: this.unsubscribeDeleteFailures,
    };
  }
}

// 導出單例
export const twurpleEventSubService = new TwurpleEventSubService();
