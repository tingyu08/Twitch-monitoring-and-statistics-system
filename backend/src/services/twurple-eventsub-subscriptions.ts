/**
 * Twurple EventSub 訂閱管理（ADN 自 twurple-eventsub.service 拆出）：
 * 監控頻道訂閱建立（四 topic callback 註冊）、退訂與訂閱物件保存。
 */
import { logger } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import {
  EVENTSUB_WRITES_SESSION,
  fetchMonitoredChannels,
  hasCheerAuthorization,
  isOwnSubscriptionRow,
  type ApiClientWithEventSub,
  type EventSubContext,
} from "./twurple-eventsub-context";
import type { ChannelCheerEventInput, EventSubEventHandlers } from "./twurple-eventsub-handlers";

// XF：訂閱建立用的事件/middleware 型別（原定義在 subscribeToChannel 內）。
// cheer 事件與 ChannelCheerEventInput 欄位相同，直接沿用。
export interface StreamOnlineEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
  startDate: Date;
}
export interface StreamOfflineEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
}
export interface ChannelUpdateEvent {
  broadcasterDisplayName: string;
  broadcasterId: string;
  streamTitle: string;
  categoryName: string;
}
export type EventSubListenerMiddleware = {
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

export class EventSubSubscriptions {
  // 取消訂閱時非 404 的 deleteSubscription 失敗累計數（getStatus 公開）。
  unsubscribeDeleteFailures = 0;

  constructor(
    private readonly ctx: EventSubContext,
    private readonly handlers: EventSubEventHandlers
  ) {}

  /**
   * 為所有被監控的頻道訂閱事件
   */
  async subscribeToMonitoredChannels(): Promise<void> {
    if (!this.ctx.middleware) {
      logger.error("TwurpleEventSub", "Middleware 尚未初始化");
      return;
    }

    try {
      // 獲取所有需要監控的頻道
      const channels = await fetchMonitoredChannels();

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
      this.ctx.scheduleRevokeReconcile();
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
    if (!this.ctx.middleware) {
      logger.error("TwurpleEventSub", "Cannot subscribe: middleware not initialized");
      return;
    }

    if (this.ctx.isRevokedChannel(twitchChannelId)) {
      return;
    }
    // 避免重複訂閱（只重建被撤銷 topic 時不跳過）
    if (!onlyTopics && this.ctx.subscribedChannels.has(twitchChannelId)) {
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
        this.ctx.subscribedChannels.add(twitchChannelId);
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

      this.ctx.subscribedChannels.add(twitchChannelId);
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
        for (const topic of onlyTopics) this.ctx.addPendingTopic(twitchChannelId, topic);
      }
    }
  }

  // XF：本次要訂的 topic（未指定為全部四個），套用 cheer 授權與
  // job 模式過濾。
  buildRequestedTopics(onlyTopics: Set<string> | undefined, cheerAuthorized: boolean): Set<string> {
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
  computeAliveTopics(twitchChannelId: string): Set<string> {
    return new Set(
      (this.ctx.subscriptionObjects.get(twitchChannelId) ?? [])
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
  async createTopicSubscriptions(
    twitchChannelId: string,
    displayName: string,
    effectiveTopics: Set<string>
  ): Promise<void> {
    const middleware = this.ctx.middleware as EventSubListenerMiddleware;

    // 訂閱 stream.online 事件
    if (effectiveTopics.has("stream.online"))
      this.rememberSubscription(
        twitchChannelId,
        "stream.online",
        await middleware.onStreamOnline(twitchChannelId, async (event: StreamOnlineEvent) => {
          // 不記 broadcasterDisplayName 明文，改記 hashLogId(broadcasterId)
          logger.info("TwurpleEventSub", `🟢 STREAM ONLINE: ${hashLogId(event.broadcasterId)}`);
          await this.handlers.handleStreamOnline(event.broadcasterId, {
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
          await this.handlers.handleStreamOffline(event.broadcasterId);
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
          await this.handlers.handleChannelUpdate(event.broadcasterId, {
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
              await this.handlers.handleChannelCheer(event);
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

  // 保存訂閱物件供退訂/重建時 stop（見 subscriptionObjects 註解）
  rememberSubscription(
    twitchChannelId: string,
    topic: string,
    subscription: { stop: () => void } | void
  ): void {
    if (!subscription || typeof subscription.stop !== "function") return;
    const list = this.ctx.subscriptionObjects.get(twitchChannelId) ?? [];
    list.push({ topic, createdAt: Date.now(), subscription }); // TK
    this.ctx.subscriptionObjects.set(twitchChannelId, list);
  }

  /**
   * stop 並移除頻道的 Twurple 訂閱物件；給 topics 時只處理
   * 這些 topic（channel.update.v2 視同 channel.update），其餘保留。
   */
  stopSubscriptions(twitchChannelId: string, topics?: Set<string>): void {
    const list = this.ctx.subscriptionObjects.get(twitchChannelId);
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
      this.ctx.subscriptionObjects.set(twitchChannelId, kept);
    } else {
      this.ctx.subscriptionObjects.delete(twitchChannelId);
    }
  }

  public async unsubscribeFromChannel(twitchChannelId: string): Promise<void> {
    // 先 stop Twurple 物件清內部快取，再用 API 清殘留訂閱。
    this.stopSubscriptions(twitchChannelId);
    if (!this.ctx.apiClient) {
      logger.error("TwurpleEventSub", "API client not initialized");
      return;
    }

    let completed = false;
    try {
      // YH：只刪本服務 callback 前綴的列。多環境共用 client ID 時
      // getSubscriptionsForUserPaginated 會回別環境的訂閱，舊寫法不
      // 檢查 callback 就刪；前綴未知（initialize 完成前）fail-closed
      // 跳過遠端刪除（stop 已按 id 刪已知訂閱），不可盲刪。
      if (!this.ctx.callbackUrlPrefix) {
        logger.warn(
          "TwurpleEventSub",
          `callback 前綴未知，跳過遠端退訂清理：${hashLogId(twitchChannelId)}`
        );
        return;
      }
      const prefix = this.ctx.callbackUrlPrefix;
      const apiClient = this.ctx.apiClient as ApiClientWithEventSub;
      // getSubscriptions 只回第一頁，改用 per-user 分頁。
      // YM：列表查詢同樣 30 秒逾時+熔斷，hang 住會拖死 reconcile；
      // 逾時走下方 catch 記入待退訂下輪重試。
      const subs = await this.ctx.callRemoteWithTimeout(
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
          await this.ctx.deleteRemoteSubscription(apiClient, sub.id);
          try {
            this.ctx.dropTwurpleSubscription(suffix);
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
              this.ctx.dropTwurpleSubscription(suffix);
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
      this.ctx.subscribedChannels.delete(twitchChannelId);
      if (completed) this.ctx.pendingUnsubscribeChannels.delete(twitchChannelId);
      else if (this.ctx.callbackUrlPrefix) this.ctx.pendingUnsubscribeChannels.add(twitchChannelId);
    }
  }
}
