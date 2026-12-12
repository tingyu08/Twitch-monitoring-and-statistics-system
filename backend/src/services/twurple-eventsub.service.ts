/**
 * Twurple EventSub Service
 * 使用 @twurple/eventsub-http 處理 Twitch EventSub Webhook 事件
 *
 * 功能：
 * - stream.online: 頻道開台即時通知
 * - stream.offline: 頻道關台即時通知
 * - channel.update: 頻道資訊變更通知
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
import type { Application } from "express";
import { Prisma } from "@prisma/client";

// Types for database query results
interface ChannelResult {
  id: string;
  channelName: string;
  twitchChannelId: string;
  isLive: boolean;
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
  title: string;
  category: string;
}
import { twurpleAuthService } from "./twurple-auth.service";
import { webSocketGateway } from "./websocket.gateway";
import { computeFinalAvgViewers, finalAvgViewersData } from "./stream-session-avg";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { importTwurpleApi, importTwurpleEventSub } from "../utils/dynamic-import";
import { runWithWriteGuard } from "../jobs/job-write-guard";
import { getSessionWriteAuthority } from "../config/session-write-authority";
import { WriteGuardKeys, CacheTags } from "../constants";
import { cacheManager } from "../utils/cache-manager";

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
  transport: {
    method: string;
    callback: string;
  };
}

// ApiClient 類型（用於類型斷言）
type ApiClientWithEventSub = {
  eventSub: {
    getSubscriptions(): Promise<{ data: EventSubSubscription[] }>;
    getSubscriptionsForUserPaginated?: (userId: string) => {
      getAll(): Promise<EventSubSubscription[]>;
    };
    deleteSubscription(id: string): Promise<void>;
    deleteAllSubscriptions(): Promise<void>;
  };
};

/**
 * cheer 日聚合 buffer 項目（第 2 輪審查 M4）。
 * live（totalBits/eventCount）與 failed（failedBits/failedEvents）分開追蹤：
 * 寫入失敗時，取走的項目總數搬進 failed 欄位；寫入期間進來的新 cheer 只加在
 * live，不繼承 failedAttempts。連續失敗達上限時只丟棄 failed 部分，live 保留。
 */
type CheerDailyAggItem = {
  streamerId: string;
  date: string;
  totalBits: number;
  eventCount: number;
  failedBits: number;
  failedEvents: number;
  // 連續寫入失敗次數：超過上限就丟棄 failed 部分，避免一筆確定性壞資料
  //（例如 ::date 轉型失敗）讓整批永遠重試、卡住其他好資料。
  failedAttempts: number;
};

class TwurpleEventSubService {
  // EventSubMiddleware 透過動態導入，使用 unknown 類型
  private middleware: unknown = null;
  // ApiClient 透過動態導入，使用 unknown 類型
  private apiClient: unknown = null;
  private isInitialized = false;
  private subscribedChannels: Set<string> = new Set();
  // 第 5 輪審查 AO：authorization_revoked / user_removed 等不可重訂的撤銷，
  // 記下來讓 reconcile 跳過，避免每輪都打一輪 Twitch API 必失敗。
  private revokedChannels: Set<string> = new Set();
  // 第 5 輪審查 AS：被撤銷的單一 topic 待重建（只重建該 topic，不要
  // 四個全重建，否則還活著的訂閱回 409 又觸發建立失敗、每輪迴圈）。
  private pendingTopicResubscribe = new Map<string, Set<string>>();
  // 第 5 輪審查 AT：保存 Twurple subscription 物件，unsubscribe 時用
  // stop() 清 Twurple 內部快取，否則頻道恢復監控時 start() 以為已恢復、
  // 不打 API，Twitch 端其實沒有訂閱。
  // 第 6 輪審查 CW：記錄 topic，重建單一 topic 前可先 stop 並移除舊物件。
  private subscriptionObjects = new Map<
    string,
    Array<{ topic: string; subscription: { stop: () => void } }>
  >();
  private reconcileTimer: NodeJS.Timeout | null = null;
  // 第 6 輪審查 CW：大量撤銷只排一次 reconcile（單一計時器合併），且
  // reconcile 不重入；執行中又被要求則結束後再補跑一次。
  private revokeReconcileTimer: NodeJS.Timeout | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private reconcileRerunRequested = false;
  private cheerDailyAggReady = false;
  private cheerDailyAggInitPromise: Promise<void> | null = null;
  private cheerDailyAggBuffer = new Map<string, CheerDailyAggItem>();
  private cheerDailyAggFlushTimer: NodeJS.Timeout | null = null;
  private cheerDailyAggFlushing = false;
  private readonly CHEER_DAILY_AGG_FLUSH_INTERVAL_MS = Number(
    process.env.CHEER_DAILY_AGG_FLUSH_INTERVAL_MS || 2000
  );
  private readonly CHEER_DAILY_AGG_FLUSH_BATCH_SIZE = Number(
    process.env.CHEER_DAILY_AGG_FLUSH_BATCH_SIZE || 200
  );
  private readonly CHEER_DAILY_AGG_MAX_BUFFER_SIZE = Number(
    process.env.CHEER_DAILY_AGG_MAX_BUFFER_SIZE || 5000
  );
  // 第 1 輪審查 #15：同一批 cheer 連續寫入失敗這麼多次後就丟棄並記 error，
  // 避免確定性壞資料（例如 ::date 轉型失敗）讓整批永遠重試。
  private readonly CHEER_DAILY_AGG_MAX_FAILED_FLUSHES = Number(
    process.env.CHEER_DAILY_AGG_MAX_FAILED_FLUSHES || 3
  );
  private static readonly CHEER_DAILY_AGG_INIT_MAX_RETRIES = 3;
  private static readonly CHEER_DAILY_AGG_INIT_RETRY_BASE_MS = 200;

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
    return retryDatabaseOperation(operation, EVENTSUB_DB_RETRY_OPTIONS);
  }

  private async runCheerDailyAggInitWithRetry(operation: () => Promise<void>): Promise<void> {
    for (let attempt = 1; attempt <= TwurpleEventSubService.CHEER_DAILY_AGG_INIT_MAX_RETRIES; attempt += 1) {
      try {
        await operation();
        return;
      } catch (error) {
        if (attempt >= TwurpleEventSubService.CHEER_DAILY_AGG_INIT_MAX_RETRIES) {
          throw error;
        }

        const backoffMs = TwurpleEventSubService.CHEER_DAILY_AGG_INIT_RETRY_BASE_MS * 2 ** (attempt - 1);
        logger.warn(
          "TwurpleEventSub",
          `cheer_daily_agg init failed (attempt ${attempt}/${TwurpleEventSubService.CHEER_DAILY_AGG_INIT_MAX_RETRIES}), retrying in ${backoffMs}ms`,
          error
        );
        await this.sleep(backoffMs);
      }
    }
  }

  private async ensureCheerDailyAggTable(): Promise<void> {
    if (this.cheerDailyAggReady) {
      return;
    }

    if (!this.cheerDailyAggInitPromise) {
      this.cheerDailyAggInitPromise = (async () => {
        await this.runCheerDailyAggInitWithRetry(async () => undefined);
        this.cheerDailyAggReady = true;
      })().catch((error) => {
        this.cheerDailyAggInitPromise = null;
        throw error;
      });
    }

    await this.cheerDailyAggInitPromise;
  }

  private async incrementCheerDailyAgg(
    streamerId: string,
    cheeredAtIso: string,
    bits: number
  ): Promise<void> {
    const date = cheeredAtIso.slice(0, 10);
    const key = `${streamerId}:${date}`;
    const current = this.cheerDailyAggBuffer.get(key);

    if (current) {
      current.totalBits += bits;
      current.eventCount += 1;
      this.cheerDailyAggBuffer.set(key, current);
    } else {
      // Enforce buffer size cap: flush immediately if at capacity before adding new key
      if (this.cheerDailyAggBuffer.size >= this.CHEER_DAILY_AGG_MAX_BUFFER_SIZE) {
        logger.warn(
          "TwurpleEventSub",
          `cheerDailyAggBuffer reached cap (${this.CHEER_DAILY_AGG_MAX_BUFFER_SIZE}), forcing immediate flush`
        );
        void this.flushCheerDailyAggBuffer().catch((err) =>
          logger.warn("TwurpleEventSub", "forced flushCheerDailyAggBuffer failed", err)
        );
      }
      this.cheerDailyAggBuffer.set(key, {
        streamerId,
        date,
        totalBits: bits,
        eventCount: 1,
        failedBits: 0,
        failedEvents: 0,
        failedAttempts: 0,
      });
    }

    this.scheduleCheerDailyAggFlush();
  }

  private scheduleCheerDailyAggFlush(): void {
    if (this.cheerDailyAggFlushTimer) {
      return;
    }

    this.cheerDailyAggFlushTimer = setTimeout(() => {
      this.cheerDailyAggFlushTimer = null;
      void this.flushCheerDailyAggBuffer().catch((err) =>
        logger.warn("TwurpleEventSub", "scheduled flushCheerDailyAggBuffer failed", err)
      );
    }, this.CHEER_DAILY_AGG_FLUSH_INTERVAL_MS);

    this.cheerDailyAggFlushTimer.unref?.();
  }

  private async flushCheerDailyAggBuffer(): Promise<void> {
    if (this.cheerDailyAggFlushing || this.cheerDailyAggBuffer.size === 0) {
      return;
    }

    this.cheerDailyAggFlushing = true;
    // 第 1 輪審查 #15：維持先取走（take-first）。`incrementCheerDailyAgg`
    // 會原地改 buffer 物件，寫入期間進來的 cheer 若還留在 buffer 裡會被
    // 正在跑的 INSERT 漏掉；先取走才能讓新 cheer 累計到新的 buffer 項目。
    // 只有「已取走」的項目才需要加回（`taken` 在 try 外宣告、delete 後才
    // 賦值；`ensureCheerDailyAggTable` 在取走之前，失敗時什麼都沒取走）。
    let taken: Array<[string, CheerDailyAggItem]> = [];
    try {
      await this.ensureCheerDailyAggTable();

      const entries = Array.from(this.cheerDailyAggBuffer.entries()).slice(
        0,
        this.CHEER_DAILY_AGG_FLUSH_BATCH_SIZE
      );
      for (const [key] of entries) {
        this.cheerDailyAggBuffer.delete(key);
      }
      taken = entries;

      // 下次 flush 寫入 live + failed 的總和；成功後兩者一起清掉。
      const values = entries.map(([, item]) =>
        Prisma.sql`(${item.streamerId}::text, ${item.date}::date, ${(item.totalBits + item.failedBits)}::integer, ${(item.eventCount + item.failedEvents)}::integer, CURRENT_TIMESTAMP)`
      );

      if (values.length > 0) {
        await this.withDbRetry(() => prisma.$executeRaw(Prisma.sql`
          INSERT INTO cheer_daily_agg ("streamerId", date, "totalBits", "eventCount", "updatedAt")
          VALUES ${Prisma.join(values)}
          ON CONFLICT("streamerId", date) DO UPDATE SET
            "totalBits" = cheer_daily_agg."totalBits" + excluded."totalBits",
            "eventCount" = cheer_daily_agg."eventCount" + excluded."eventCount",
            "updatedAt" = CURRENT_TIMESTAMP
        `));
      }
    } catch (error) {
      // 第 1 輪審查 #15 延續：重複計算風險（可接受，cheer 聚合是估算性質的統計）：
      // (1) withDbRetry 內部重試時「commit 成功但連線斷掉」會重算一次；
      // (2) 失敗的 failed 部分被加回，下次 flush 成功時也會重算一次。
      // 重試節奏是下一個 flush 週期（2 秒），不立即重試（withDbRetry 內部已
      // backoff 約 6–12 秒）。注意：重試期間 cheerDailyAggFlushing=true，
      // 滿額強制 flush 不會執行，buffer 可能暫時超過 5000 筆軟上限，可以接受。
      // 第 2 輪審查 M4：失敗時只把取走的項目總數（live + failed）搬進目前
      // buffer 同 key 項目的 failed 欄位；寫入期間進來的新 cheer 只加在 live，
      // 不繼承 failedAttempts。連續失敗超過上限時只丟棄 failed 部分（live 保留），
      // 並失效 REVENUE_BITS_AGG 讓下次 revenue 檢視從 cheer_events 重建。
      // 丟的是整個 taken（live + failed），current 完全不動：不要先把 taken 併進
      // current.failed 再丟，否則 current 的 failed 欄位語意會變亂。
      // 註：current 一定是取走之後才新建的，它的 failed 欄位必定是 0（帶 failed
      // 部分的項目都在 taken 裡，Map 的 key 不重複）；max 當防禦。
      let droppedAny = false;
      for (const [key, item] of taken) {
        const attempts = item.failedAttempts + 1;
        if (attempts >= this.CHEER_DAILY_AGG_MAX_FAILED_FLUSHES) {
          logger.error(
            "TwurpleEventSub",
            `cheer_daily_agg 連續 ${attempts} 次寫入失敗，丟棄 streamer=${item.streamerId} date=${item.date} totalBits=${item.totalBits + item.failedBits} eventCount=${item.eventCount + item.failedEvents}`,
            error
          );
          droppedAny = true;
          continue;
        }
        const current = this.cheerDailyAggBuffer.get(key);
        if (current) {
          current.failedBits += item.totalBits + item.failedBits;
          current.failedEvents += item.eventCount + item.failedEvents;
          current.failedAttempts = Math.max(current.failedAttempts, attempts);
          this.cheerDailyAggBuffer.set(key, current);
        } else {
          this.cheerDailyAggBuffer.set(key, {
            ...item,
            totalBits: 0,
            eventCount: 0,
            failedBits: item.totalBits + item.failedBits,
            failedEvents: item.eventCount + item.failedEvents,
            failedAttempts: attempts,
          });
        }
      }
      if (droppedAny) {
        // 丟棄的只是 cheer_daily_agg 這個衍生快取：cheer_events 有原始紀錄，
        // 下次 revenue 檢視會從 cheer_events 覆寫最近 3 天重建。一次 flush 最多
        // 失效一次。註：失效的只是 bits_daily_agg_recent_refresh 這個 key；
        // getBitsStats 結果本身的快取仍要等 5 分鐘 TTL 到期，之後
        // refreshBitsDailyAgg 覆寫最近 3 天才算修好（最多 5 分鐘延遲，可接受）。
        // 不用 isDataError 分類：refreshBitsDailyAgg 對最近 3 天是覆寫，buffer
        // 留著也沒用；3 次失敗不到 1 分鐘，丟棄的日期一定落在 3 天重建視窗內。
        void cacheManager.invalidateTag(CacheTags.REVENUE_BITS_AGG).catch((err) =>
          logger.warn("TwurpleEventSub", "invalidate REVENUE_BITS_AGG failed", err)
        );
      }
      logger.warn("TwurpleEventSub", "flush cheer_daily_agg buffer failed", error);
    } finally {
      this.cheerDailyAggFlushing = false;
      if (this.cheerDailyAggBuffer.size > 0) {
        this.scheduleCheerDailyAggFlush();
      }
    }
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
        logger: { minLevel: "error" }, // 隱藏 rate-limit 警告
      });
      this.apiClient = apiClient;

      // 3. 解析 hostname (移除 protocol 和路徑)
      const url = new URL(config.hostName);
      const hostName = url.hostname;

      logger.info("TwurpleEventSub", `使用 Hostname 初始化中: ${hostName}`);

      // 4. 創建 EventSub Middleware
      const { EventSubMiddleware } = await importTwurpleEventSub();
      this.middleware = new EventSubMiddleware({
        apiClient,
        hostName,
        pathPrefix: config.pathPrefix || "/api/eventsub",
        secret: config.secret,
        logger: {
          minLevel: "error", // 第 5 輪 AO：critical 會吞掉訂閱建立失敗
        },
      });

      // 5. 將 middleware 應用到 Express (必須在其他 body-parser 之前)
      await (this.middleware as { apply: (app: Application) => Promise<void> }).apply(app);

      this.isInitialized = true;
      logger.info("TwurpleEventSub", "EventSub Middleware 已應用至 Express");

      // 6. 標記為就緒 (開始接收事件)
      await (this.middleware as { markAsReady: () => Promise<void> }).markAsReady();
      logger.info("TwurpleEventSub", "EventSub 服務已就緒，開始監聽事件");

      // 7. 訂閱所有被監控的頻道
      this.registerSubscriptionListeners();
      await this.subscribeToMonitoredChannels();
      // 第 5 輪審查 AO：訂閱不能只在啟動時建立。新監控頻道、被撤銷的
      // 訂閱都要靠定期 reconcile 修復，否則即時事件無聲停止到重啟。
      if (!this.reconcileTimer) {
        this.reconcileTimer = setInterval(
          () => void this.reconcileSubscriptions(),
          Number(process.env.EVENTSUB_RECONCILE_INTERVAL_MS || 30 * 60 * 1000)
        );
        this.reconcileTimer.unref?.();
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "服務初始化失敗", error);
      throw error;
    }
  }

  private registerSubscriptionListeners(): void {
    const middleware = this.middleware as {
      onRevoke?: (
        handler: (subscription: unknown, status: string) => void
      ) => void;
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
      const broadcasterId = broadcasterIdOf(subscription);
      logger.warn("TwurpleEventSub", `訂閱被撤銷：${broadcasterId ?? "unknown"} (${status})`);
      if (!broadcasterId) return;
      const retryable =
        status === "notification_failures_exceeded" ||
        status === "webhook_callback_verification_failed";
      if (retryable) {
        this.revokedChannels.delete(broadcasterId);
        const topic = topicOf(subscription);
        if (topic) {
          const topics = this.pendingTopicResubscribe.get(broadcasterId) ?? new Set();
          topics.add(topic);
          this.pendingTopicResubscribe.set(broadcasterId, topics);
        }
        // 第 6 輪審查 CW：已有排程就不再排，同一波撤銷合併成一次 reconcile。
        if (!this.revokeReconcileTimer) {
          this.revokeReconcileTimer = setTimeout(() => {
            this.revokeReconcileTimer = null;
            void this.reconcileSubscriptions();
          }, 60_000);
          this.revokeReconcileTimer.unref?.();
        }
      } else {
        this.revokedChannels.add(broadcasterId);
        this.subscribedChannels.delete(broadcasterId);
      }
    });

    middleware.onSubscriptionCreateFailure?.((subscription, error) => {
      const broadcasterId = broadcasterIdOf(subscription);
      logger.error(
        "TwurpleEventSub",
        `訂閱建立失敗：${broadcasterId ?? "unknown"}`,
        error
      );
      // 不要因此把頻道從 subscribedChannels 移除：單一 topic 建立失敗
      // （例如 409 已存在）不代表其他 topic 沒訂閱，移除會造成 reconcile
      // 每輪重建迴圈。
    });
  }

  /**
   * 第 5 輪審查 AO：定期對帳。補上新監控/被撤銷後可重訂的頻道，
   * 移除已不監控頻道的訂閱（webhook 有 max_total_cost 上限，只增不減
   * 會用完額度）。
   */
  public reconcileSubscriptions(): Promise<void> {
    if (!this.middleware || !this.isInitialized) return Promise.resolve();
    // 第 6 輪審查 CW：防重入。執行中再被呼叫只標記補跑，避免並行查詢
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

  private async runReconcile(): Promise<void> {
    try {
      const channels = await this.withDbRetry(() =>
        prisma.channel.findMany({
          where: { isMonitored: true },
          select: { twitchChannelId: true, channelName: true },
        })
      );
      const monitored = new Set(channels.map((c) => c.twitchChannelId));
      for (const [twitchChannelId, topics] of Array.from(this.pendingTopicResubscribe)) {
        this.pendingTopicResubscribe.delete(twitchChannelId);
        if (monitored.has(twitchChannelId) && !this.revokedChannels.has(twitchChannelId)) {
          await this.subscribeToChannel(twitchChannelId, undefined, topics);
        }
      }
      for (const channel of channels) {
        if (
          !this.subscribedChannels.has(channel.twitchChannelId) &&
          !this.revokedChannels.has(channel.twitchChannelId)
        ) {
          await this.subscribeToChannel(channel.twitchChannelId, channel.channelName);
        }
      }
      for (const twitchChannelId of Array.from(this.subscribedChannels)) {
        if (!monitored.has(twitchChannelId)) {
          await this.unsubscribeFromChannel(twitchChannelId);
        }
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "訂閱 reconcile 失敗", error);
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
      const channels = await this.withDbRetry(() =>
        prisma.channel.findMany({
          where: { isMonitored: true },
          select: { twitchChannelId: true, channelName: true },
        })
      );

      logger.info("TwurpleEventSub", `發現 ${channels.length} 個需要監控的頻道`);

      for (const channel of channels) {
        await this.subscribeToChannel(channel.twitchChannelId, channel.channelName);
      }

      logger.info("TwurpleEventSub", "所有監控頻道訂閱完成");
    } catch (error) {
      logger.error("TwurpleEventSub", "頻道訂閱發生錯誤", error);
    }
  }

  /**
   * 訂閱單一頻道的事件
   */
  public async subscribeToChannel(
    twitchChannelId: string,
    channelName?: string,
    onlyTopics?: Set<string>
  ): Promise<void> {
    if (!this.middleware) {
      logger.error("TwurpleEventSub", "Cannot subscribe: middleware not initialized");
      return;
    }

    if (this.revokedChannels.has(twitchChannelId)) {
      return;
    }
    // 避免重複訂閱（只重建被撤銷 topic 時不跳過）
    if (!onlyTopics && this.subscribedChannels.has(twitchChannelId)) {
      logger.info("TwurpleEventSub", `Already subscribed to ${channelName || twitchChannelId}`);
      return;
    }

    const displayName = channelName || twitchChannelId;

    try {
      // EventSub 事件類型定義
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
      interface ChannelCheerEvent {
        broadcasterId: string;
        broadcasterDisplayName: string;
        userId?: string;
        userDisplayName?: string;
        bits: number;
        message?: string;
        isAnonymous: boolean;
      }

      type Middleware = {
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
          callback: (event: ChannelCheerEvent) => Promise<void>
        ) => Promise<{ stop: () => void } | void>;
      };

      const middleware = this.middleware as Middleware;

      // 第 6 輪審查 CW：重訂前先 stop 並移除同 topic 的舊物件，避免 Twurple
      // 重複訂閱與 subscriptionObjects 只增不減。
      this.stopSubscriptions(twitchChannelId, onlyTopics);

      // 訂閱 stream.online 事件
      if (!onlyTopics || onlyTopics.has("stream.online")) this.rememberSubscription(twitchChannelId, "stream.online", await middleware.onStreamOnline(twitchChannelId, async (event: StreamOnlineEvent) => {
        logger.info("TwurpleEventSub", `🟢 STREAM ONLINE: ${event.broadcasterDisplayName}`);
        await this.handleStreamOnline(event.broadcasterId, {
          displayName: event.broadcasterDisplayName,
          startedAt: event.startDate,
        });
      }));

      // 訂閱 stream.offline 事件
      if (!onlyTopics || onlyTopics.has("stream.offline")) this.rememberSubscription(twitchChannelId, "stream.offline", await middleware.onStreamOffline(twitchChannelId, async (event: StreamOfflineEvent) => {
        logger.info("TwurpleEventSub", `🔴 STREAM OFFLINE: ${event.broadcasterDisplayName}`);
        await this.handleStreamOffline(event.broadcasterId);
      }));

      // 訂閱 channel.update 事件
      if (!onlyTopics || onlyTopics.has("channel.update") || onlyTopics.has("channel.update.v2")) this.rememberSubscription(twitchChannelId, "channel.update", await middleware.onChannelUpdate(twitchChannelId, async (event: ChannelUpdateEvent) => {
        logger.info(
          "TwurpleEventSub",
          `📝 CHANNEL UPDATE: ${event.broadcasterDisplayName} - "${event.streamTitle}" [${event.categoryName}]`
        );
        await this.handleChannelUpdate(event.broadcasterId, {
          title: event.streamTitle,
          category: event.categoryName,
        });
      }));

      // 訂閱 channel.cheer 事件 (Bits 贊助)
      // 注意：需要 bits:read 權限，僅對有授權的實況主頻道有效
      try {
        if (!onlyTopics || onlyTopics.has("channel.cheer"))
        this.rememberSubscription(twitchChannelId, "channel.cheer", await middleware.onChannelCheer(twitchChannelId, async (event: ChannelCheerEvent) => {
          // 第 6 輪審查 CI：不在正式 log 記觀眾名稱與頻道（個人行為明細）。
          logger.debug("TwurpleEventSub", `💎 CHEER: ${event.bits} bits`);
          await this.handleChannelCheer(event);
        }));
      } catch {
        // bits:read 權限可能不足，忽略此錯誤
        logger.debug(
          "TwurpleEventSub",
          `Skipped cheer subscription for ${displayName} (likely no bits:read permission)`
        );
      }

      this.subscribedChannels.add(twitchChannelId);
      // logger.info("TwurpleEventSub", `✅ Subscribed to: ${displayName}`);
    } catch (error) {
      logger.error("TwurpleEventSub", `Failed to subscribe to ${displayName}`, error);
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
        logger.warn("TwurpleEventSub", `Channel not found: ${twitchChannelId}`);
        return;
      }

      if (!EVENTSUB_WRITES_SESSION) {
        await retryDatabaseOperation(() =>
          prisma.channel.update({
            where: { id: channel.id },
            data: { isLive: true, currentStreamStartedAt: data.startedAt },
          })
        );
      } else {
        let created = false;
await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_CREATE, async () => {
        // 使用重試機制檢查是否已有進行中的 session
          const existingSession = await retryDatabaseOperation<StreamSessionResult | null>(() =>
            prisma.streamSession.findFirst({
              where: {
                channelId: channel.id,
                endedAt: null,
              },
            })
          );

          if (existingSession) {
            return;
          }

          // 使用重試機制創建新的 StreamSession 並更新頻道狀態（使用 transaction）
          await retryDatabaseOperation(() =>
            prisma.$transaction([
              prisma.streamSession.create({
                data: {
                  channelId: channel.id,
                  twitchStreamId: `eventsub_${twitchChannelId}_${data.startedAt.getTime()}`,
                  startedAt: data.startedAt,
                  title: "",
                  category: "",
                },
              }),
              prisma.channel.update({
                where: { id: channel.id },
                data: { isLive: true, currentStreamStartedAt: data.startedAt },
              }),
            ])
          );
          created = true;
        });

        if (!created) {
          logger.debug("TwurpleEventSub", `Session already exists for ${data.displayName}`);
          return;
        }
      }

      // 推送 WebSocket 事件
      webSocketGateway.broadcastStreamStatus("stream.online", {
        channelId: channel.id,
        channelName: channel.channelName,
        twitchChannelId,
        displayName: data.displayName,
        startedAt: data.startedAt,
      });

      logger.info("TwurpleEventSub", `Stream online: ${data.displayName} (WebSocket event sent)`);
    } catch (error) {
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle stream.online for ${data.displayName}`,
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
        logger.warn("TwurpleEventSub", `Channel not found: ${twitchChannelId}`);
        return;
      }

      let durationSeconds = 0;
      let updated = false;
      if (!EVENTSUB_WRITES_SESSION) {
        await retryDatabaseOperation(() =>
          prisma.channel.update({
            where: { id: channel.id },
            data: {
              isLive: false,
              currentViewerCount: 0,
              currentStreamStartedAt: null,
            },
          })
        );
        updated = true;
      } else {
await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, async () => {
        // 使用重試機制找到進行中的 session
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

          // 計算時長
          const endedAt = new Date();
          durationSeconds = Math.floor((endedAt.getTime() - openSession.startedAt.getTime()) / 1000);
          // 第 6 輪審查 BM：結束時用 stream_metrics 真平均取代直播中的 EMA 近似
          const finalAvg = await computeFinalAvgViewers(openSession.id);

          // 使用重試機制更新 session 和頻道狀態（使用 transaction）
          await retryDatabaseOperation(() =>
            prisma.$transaction([
              prisma.streamSession.update({
                where: { id: openSession.id },
                data: { endedAt, durationSeconds, ...finalAvgViewersData(finalAvg) },
              }),
              prisma.channel.update({
                where: { id: channel.id },
                data: {
                  isLive: false,
                  currentViewerCount: 0,
                  currentStreamStartedAt: null,
                },
              }),
            ])
          );

          updated = true;
        });
      }

      if (!updated) {
        logger.debug("TwurpleEventSub", `No open session found for ${channel.channelName}`);
        return;
      }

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
        `Failed to handle stream.offline for ${twitchChannelId}`,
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
        `Failed to handle channel.update for ${twitchChannelId}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理 Bits 贊助事件
   * eslint-disable-next-line @typescript-eslint/no-explicit-any
   */
  private async handleChannelCheer(event: {
    broadcasterId: string;
    broadcasterDisplayName: string;
    userId?: string;
    userDisplayName?: string;
    bits: number;
    message?: string;
    isAnonymous: boolean;
  }): Promise<void> {
    try {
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

      const cheeredAt = new Date();
      // 第 6 輪審查 BD：cheeredDate 直接在 create 寫入（UTC 午夜，與舊
      // UPDATE 的 ::date 語意一致）。舊寫法 create 與 UPDATE 不在同一
      // transaction，UPDATE 失敗或程序中斷會讓 cheeredDate 永久 NULL，
      // 該筆 bits 被收益聚合與 CSV 匯出排除且永不回補。
      const cheeredDate = new Date(
        Date.UTC(cheeredAt.getUTCFullYear(), cheeredAt.getUTCMonth(), cheeredAt.getUTCDate())
      );

      await this.withDbRetry(() =>
        prisma.cheerEvent.create({
          data: {
            streamerId: streamer.id,
            twitchUserId: event.isAnonymous ? null : event.userId,
            userName: event.isAnonymous ? null : event.userDisplayName,
            bits: event.bits,
            message: event.message,
            isAnonymous: event.isAnonymous,
            cheeredAt,
            cheeredDate,
          },
        })
      );

      await this.incrementCheerDailyAgg(streamer.id, cheeredAt.toISOString(), event.bits);

      // 第 6 輪審查 CU：不記錄觀眾名稱與頻道（個資），降為 debug 只留 bits
      logger.debug("TwurpleEventSub", `Saved cheer event: ${event.bits} bits`);
    } catch (error) {
      logger.error("TwurpleEventSub", "Error handling channel.cheer", error);
    }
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
    list.push({ topic, subscription });
    this.subscriptionObjects.set(twitchChannelId, list);
  }

  /**
   * 第 6 輪審查 CW：stop 並移除頻道的 Twurple 訂閱物件；給 topics 時只處理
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
    // 先 stop() Twurple 物件清內部快取，再用 API 清殘留訂閱。
    this.stopSubscriptions(twitchChannelId);
    if (!this.apiClient) {
      logger.error("TwurpleEventSub", "API client not initialized");
      return;
    }

    try {
      const apiClient = this.apiClient as ApiClientWithEventSub;
      // 第 5 輪審查 AS：getSubscriptions 只回第一頁，改用 per-user 分頁。
      const subs = apiClient.eventSub.getSubscriptionsForUserPaginated
        ? await apiClient.eventSub.getSubscriptionsForUserPaginated(twitchChannelId).getAll()
        : (await apiClient.eventSub.getSubscriptions()).data;

      for (const sub of subs) {
        const condition = sub.condition as { broadcaster_user_id?: string };
        if (!condition?.broadcaster_user_id || condition.broadcaster_user_id === twitchChannelId) {
          try {
            await apiClient.eventSub.deleteSubscription(sub.id);
            logger.info("TwurpleEventSub", `Unsubscribed: ${sub.type} for ${twitchChannelId}`);
          } catch {
            // stop() 已在背景刪除時這裡會 404，忽略（第 5 輪審查 AU）
          }
        }
      }

    } catch (error) {
      logger.error("TwurpleEventSub", `Failed to unsubscribe from ${twitchChannelId}`, error);
    } finally {
      this.subscribedChannels.delete(twitchChannelId);
    }
  }

  /**
   * 列出所有訂閱
   */
  public async listSubscriptions(): Promise<{ type: string; status: string; id: string }[]> {
    if (!this.apiClient) {
      logger.error("TwurpleEventSub", "API client not initialized");
      return [];
    }

    try {
      const apiClient = this.apiClient as ApiClientWithEventSub;
      const subscriptions = await apiClient.eventSub.getSubscriptions();

      logger.info("EventSub", `Currently active subscriptions: ${subscriptions.data.length}`);

      const result = subscriptions.data.map((sub: EventSubSubscription) => ({
        id: sub.id,
        type: sub.type,
        status: sub.status,
      }));

      logger.info("TwurpleEventSub", `Total subscriptions: ${result.length}`);
      return result;
    } catch (error) {
      logger.error("TwurpleEventSub", "Failed to list subscriptions", error);
      return [];
    }
  }

  /**
   * 清除所有訂閱
   */
  public async clearAllSubscriptions(): Promise<number> {
    if (!this.apiClient) {
      logger.error("TwurpleEventSub", "API client not initialized");
      return 0;
    }

    try {
      const apiClient = this.apiClient as ApiClientWithEventSub;
      const subscriptions = await apiClient.eventSub.getSubscriptions();
      const count = subscriptions.data.length;

      logger.info("TwurpleEventSub", `Clearing ${count} subscriptions...`);

      for (const sub of subscriptions.data) {
        await apiClient.eventSub.deleteSubscription(sub.id);
      }

      this.subscribedChannels.clear();
      logger.info("TwurpleEventSub", "All subscriptions cleared");
      return count;
    } catch (error) {
      logger.error("TwurpleEventSub", "Failed to clear subscriptions", error);
      return 0;
    }
  }

  /**
   * 獲取服務狀態
   */
  public getStatus(): {
    initialized: boolean;
    subscribedChannels: number;
  } {
    return {
      initialized: this.isInitialized,
      subscribedChannels: this.subscribedChannels.size,
    };
  }
}

// 導出單例
export const twurpleEventSubService = new TwurpleEventSubService();
