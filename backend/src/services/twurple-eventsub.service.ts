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
 *
 * ADN 拆分：本檔為薄 facade，實作依職責分至
 * twurple-eventsub-context（共享狀態/型別/小幫手）、-lifecycle
 * （初始化/listener）、-reconcile（對帳）、-subscriptions（訂閱管理）、
 * -handlers（事件處理）。公開 API 與行為不變。
 */
import type { Application } from "express";
import { EventSubContext } from "./twurple-eventsub-context";
import { EventSubEventHandlers } from "./twurple-eventsub-handlers";
import { EventSubLifecycle, type EventSubConfig } from "./twurple-eventsub-lifecycle";
import { EventSubReconciler } from "./twurple-eventsub-reconcile";
import { EventSubSubscriptions } from "./twurple-eventsub-subscriptions";

export { invalidateViewerChannelsCache } from "./twurple-eventsub-handlers";

class TwurpleEventSubService {
  // reconcileCallback 以 closure 延遲求值：ctx 建構時 reconciler 尚未
  // 建立，但 scheduleRevokeReconcile 只在 initialize 之後才可能被呼叫。
  private readonly ctx: EventSubContext = new EventSubContext(() =>
    this.reconciler.reconcileSubscriptions()
  );
  private readonly handlers = new EventSubEventHandlers();
  private readonly subscriptions = new EventSubSubscriptions(this.ctx, this.handlers);
  private readonly reconciler: EventSubReconciler = new EventSubReconciler(
    this.ctx,
    this.subscriptions
  );
  private readonly lifecycle = new EventSubLifecycle(this.ctx, this.subscriptions, this.reconciler);

  public async initialize(app: Application, config: EventSubConfig): Promise<void> {
    return this.lifecycle.initialize(app, config);
  }

  // 不可寫成 async：並行呼叫須回傳同一個 promise（防重入語意）。
  public reconcileSubscriptions(): Promise<void> {
    return this.reconciler.reconcileSubscriptions();
  }

  public async subscribeToChannel(
    twitchChannelId: string,
    channelName?: string,
    onlyTopics?: Set<string>,
    // cheer 是否有 bits:read 授權證據。啟動/reconcile 一律傳 DB 判定；
    // 未傳維持舊行為（明確指定 topic 的呼叫端自行負責）。
    cheerAuthorized: boolean = true
  ): Promise<void> {
    return this.subscriptions.subscribeToChannel(
      twitchChannelId,
      channelName,
      onlyTopics,
      cheerAuthorized
    );
  }

  public async unsubscribeFromChannel(twitchChannelId: string): Promise<void> {
    return this.subscriptions.unsubscribeFromChannel(twitchChannelId);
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
      initialized: this.ctx.isInitialized,
      subscribedChannels: this.ctx.subscribedChannels.size,
      unsubscribeDeleteFailures: this.subscriptions.unsubscribeDeleteFailures,
    };
  }
}

// 導出單例
export const twurpleEventSubService = new TwurpleEventSubService();
