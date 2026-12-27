/**
 * Twurple EventSub 生命週期（自 twurple-eventsub.service 拆出）：
 * middleware 初始化（路由 guard/markAsReady/reconcile timer）與
 * 撤銷/建立失敗 listener 註冊。
 */
import type { Application, NextFunction, Request, Response } from "express";
import { twurpleAuthService } from "./twurple-auth.service";
import { logger, twurpleLoggerOptions } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { readEnv } from "../config/env-schema";
import { importTwurpleApi, importTwurpleEventSub } from "../utils/esm-import";
import { createThrottledWarn } from "../utils/throttled-warn";
import type { EventSubContext } from "./twurple-eventsub-context";
import type { EventSubReconciler } from "./twurple-eventsub-reconcile";
import type { EventSubSubscriptions } from "./twurple-eventsub-subscriptions";

// EventSub 路由錯誤（假簽名非 JSON、%FF 解碼失敗等）
// 匿名可無限觸發，log 必須節流，不能逐筆印 stack。
const warnEventSubRequestError = createThrottledWarn("TwurpleEventSub", "EventSub request error");

// EventSub 配置介面
export interface EventSubConfig {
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

export class EventSubLifecycle {
  reconcileTimer: NodeJS.Timeout | null = null;
  // middleware 已 apply 旗標，重試初始化不重複掛路由
  middlewareApplied = false;

  constructor(
    private readonly ctx: EventSubContext,
    private readonly subscriptions: EventSubSubscriptions,
    private readonly reconciler: EventSubReconciler
  ) {}

  /**
   * 初始化 EventSub 服務
   * @param app Express 應用實例
   * @param config EventSub 配置
   */
  public async initialize(app: Application, config: EventSubConfig): Promise<void> {
    if (this.ctx.isInitialized) {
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
      this.ctx.apiClient = apiClient;

      // 3. 解析 hostname (移除 protocol 和路徑)
      const url = new URL(config.hostName);
      const hostName = url.hostname;
      // 比照 Twurple _buildHookUrl 組 callback 前綴（pathPrefix 去頭尾斜線）
      const trimmedPrefix = (config.pathPrefix || "/api/eventsub").replace(/^\/|\/$/g, "");
      this.ctx.callbackUrlPrefix = `https://${hostName}${trimmedPrefix ? `/${trimmedPrefix}` : ""}/event/`;

      logger.info("TwurpleEventSub", `使用 Hostname 初始化中: ${hostName}`);

      // 4. 創建 EventSub Middleware（重試時沿用已 apply 的 middleware）
      if (!this.ctx.middleware) {
        const { EventSubMiddleware } = await importTwurpleEventSub();
        this.ctx.middleware = new EventSubMiddleware({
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
        await (this.ctx.middleware as { apply: (app: Application) => Promise<void> }).apply(app);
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
      // 記錄（刻意不包短逾時 race）：底層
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
          await (this.ctx.middleware as { markAsReady: () => Promise<void> }).markAsReady();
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
      await this.subscriptions.subscribeToMonitoredChannels();
      // 訂閱不能只在啟動時建立。新監控頻道、被撤銷的
      // 訂閱都要靠定期 reconcile 修復，否則即時事件無聲停止到重啟。
      if (!this.reconcileTimer) {
        this.reconcileTimer = setInterval(
          () => void this.reconciler.reconcileSubscriptions(),
          readEnv("EVENTSUB_RECONCILE_INTERVAL_MS")
        );
        this.reconcileTimer.unref?.();
      }
      this.ctx.isInitialized = true;
    } catch (error) {
      logger.error("TwurpleEventSub", "服務初始化失敗", error);
      throw error;
    }
  }

  registerSubscriptionListeners(): void {
    const middleware = this.ctx.middleware as {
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
      // 記錄撤銷時刻，adopt 跳過抓取期間被撤銷的舊快照列
      const revokedId = (subscription as { id?: string })?.id;
      if (revokedId) this.ctx.revokedRemoteAt.set(revokedId, Date.now());
      const broadcasterId = broadcasterIdOf(subscription);
      // broadcasterId 以 hashLogId 記錄，不寫明文
      logger.warn("TwurpleEventSub", `訂閱被撤銷：${hashLogId(broadcasterId)} (${status})`);
      if (!broadcasterId) return;
      // 撤銷後移除該 topic 的訂閱物件。Twurple revoke 不清物件上的
      // _twitchSubscriptionData，留著會被活訂閱判斷誤認仍存活、永不補訂
      const revokedTopic = topicOf(subscription);
      if (revokedTopic) {
        const list = this.ctx.subscriptionObjects.get(broadcasterId);
        if (list) {
          const kept = list.filter(
            (entry) =>
              entry.topic !== revokedTopic &&
              !(entry.topic === "channel.update" && revokedTopic === "channel.update.v2")
          );
          if (kept.length > 0) this.ctx.subscriptionObjects.set(broadcasterId, kept);
          else this.ctx.subscriptionObjects.delete(broadcasterId);
        }
      }
      const retryable =
        status === "notification_failures_exceeded" ||
        status === "webhook_callback_verification_failed";
      if (revokedTopic === "channel.cheer" && status === "authorization_revoked") {
        // cheer 授權被撤銷只影響 cheer，比照建立失敗 403 路徑
        // 只節流 cheer 1 小時；標記整個頻道會連核心 topic 的補訂與
        // 遺失偵測一起停 1 小時（健康核心訂閱本身不受影響）。
        this.ctx.cheerForbiddenAt.set(broadcasterId, Date.now());
        this.ctx.addPendingTopic(broadcasterId, revokedTopic);
      } else if (retryable) {
        this.ctx.revokedChannels.delete(broadcasterId);
        const topic = topicOf(subscription);
        if (topic) this.ctx.addPendingTopic(broadcasterId, topic);
        this.ctx.scheduleRevokeReconcile();
      } else {
        this.ctx.revokedChannels.set(broadcasterId, Date.now());
        this.ctx.subscribedChannels.delete(broadcasterId);
      }
    });

    middleware.onSubscriptionCreateFailure?.((subscription, error) => {
      const broadcasterId = broadcasterIdOf(subscription);
      const statusCode =
        (error as { statusCode?: number; status?: number })?.statusCode ??
        (error as { status?: number })?.status;
      const topic = topicOf(subscription);
      // cheer 只在 DB 有 bits:read 證據時才訂閱，403 代表授權已撤銷
      // 但 DB 尚未更新，降 debug 不印 stack，避免淹沒真正的建立失敗。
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
      // 403 以外的建立失敗不分狀態碼（含 409）都排補訂，否則該 topic
      // 永遠不存在、cheer Bits 永久漏記；403 走下方分支，不進快速補訂。
      if (!broadcasterId) return;
      if (statusCode === 403) {
        // 核心 topic 缺授權才標記撤銷（標記過期後 reconcile 再試）；
        // channel.cheer 403 只節流 cheer 本身，不可標記整個頻道，
        // 否則同批其他 topic 的補訂會被跳過且 pending 被丟棄。DB 已無
        // bits:read 證據時，reconcile 會丟棄該 pending，不無限保留。
        if (topic === "channel.cheer") {
          this.ctx.cheerForbiddenAt.set(broadcasterId, Date.now());
          this.ctx.addPendingTopic(broadcasterId, topic);
        } else if (topic) {
          this.ctx.revokedChannels.set(broadcasterId, Date.now());
          // 同時放進 pending，標記過期後 reconcile 才會補訂該 topic
          // （頻道已在 subscribedChannels，否則兩個迴圈都跳過）
          this.ctx.addPendingTopic(broadcasterId, topic);
        }
        return;
      }
      // 409 可能是舊訂閱刪除未完成就重建的競態，與其他非 403 失敗
      // 共用下方計數上限（自上次失敗起 24 小時滑動窗內超過 5 次改
      // 週期 reconcile 低頻重試），持續失敗不無限每分鐘迴圈。
      if (!topic) return;
      const retryKey = `${broadcasterId}:${topic}`;
      // 順手修剪逾 24 小時窗的計數，避免頻道流動下 Map 只增不刪
      for (const [key, entry] of this.ctx.createFailureRetries) {
        if (Date.now() - entry.lastAt >= 24 * 60 * 60 * 1000) {
          this.ctx.createFailureRetries.delete(key);
        }
      }
      // 次數以 24 小時窗計，成功補訂後隔天再失敗
      // 不會被一輩子累計的上限擋下
      const prev = this.ctx.createFailureRetries.get(retryKey);
      const attempts = prev && Date.now() - prev.lastAt < 24 * 60 * 60 * 1000 ? prev.count + 1 : 1;
      this.ctx.createFailureRetries.set(retryKey, { count: attempts, lastAt: Date.now() });
      this.ctx.addPendingTopic(broadcasterId, topic);
      // 達上限不放棄，保留 pending 由 30 分鐘 reconcile 低頻重試；
      // 未達上限才排 60 秒快速補訂
      if (attempts > 5) {
        // 上限 log 只在跨過上限那次記（attempts===6），之後每輪
        // 週期重試失敗已有上方建立失敗 error，不再雙倍灌 log
        if (attempts === 6) {
          logger.error(
            "TwurpleEventSub",
            `訂閱建立補訂已達快速上限，改週期重試：${hashLogId(broadcasterId)} ${topic}`
          );
        }
        return;
      }
      this.ctx.scheduleRevokeReconcile();
    });
  }
}
