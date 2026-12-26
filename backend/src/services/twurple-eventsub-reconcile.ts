/**
 * Twurple EventSub 訂閱對帳（ADN 自 twurple-eventsub.service 拆出）：
 * 遠端訂閱比對/adopt/壞列 sweep、pending 補訂與監控清單同步。
 */
import { logger } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { readEnv } from "../config/env-schema";
import {
  EVENTSUB_WRITES_SESSION,
  fetchMonitoredChannels,
  hasCheerAuthorization,
  isOwnSubscriptionRow,
  type ApiClientWithEventSub,
  type EventSubContext,
  type EventSubSubscription,
  type MonitoredChannelRow,
} from "./twurple-eventsub-context";
import type { EventSubSubscriptions } from "./twurple-eventsub-subscriptions";

// XF：遠端訂閱以 callback 後綴（即 Twurple subscription id，
// topic.channelId；channel.update 的 id 是 channel.update.v2.<channelId>）
// 索引，只收本服務 callback 前綴、且後綴不含路徑分隔的列。
// YH：健康列（enabled/pending）與壞狀態列分開索引。同一後綴可能
// 同時有死列與健康列（撤銷後重建成功、死列未清），單一 Map 後者
// 覆蓋前者會讓 queueMissing 誤判遺失、丟掉健康 entry 重建後 409
// 不收斂；健康列優先，壞列另列清單由 sweep 刪除。
export function indexRemoteSubscriptions(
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

export class EventSubReconciler {
  // reconcile 不重入；執行中又被要求則結束後再補跑一次。
  reconcilePromise: Promise<void> | null = null;
  reconcileRerunRequested = false;

  constructor(
    private readonly ctx: EventSubContext,
    private readonly subscriptions: EventSubSubscriptions
  ) {}

  /**
   * 定期對帳。補上新監控/被撤銷後可重訂的頻道，
   * 移除已不監控頻道的訂閱（webhook 有 max_total_cost 上限，只增不減
   * 會用完額度）。
   */
  public reconcileSubscriptions(): Promise<void> {
    if (!this.ctx.middleware || !this.ctx.isInitialized) return Promise.resolve();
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
  async detectRemoteMissingSubscriptions(monitored: Set<string>): Promise<void> {
    if (!this.ctx.apiClient || !this.ctx.callbackUrlPrefix) return;
    const apiClient = this.ctx.apiClient as ApiClientWithEventSub;
    const fetchStartedAt = Date.now();
    const remote = await this.ctx.fetchRemoteSubscriptions(apiClient);
    // 抓取失敗（null）跳過本輪比對；遠端回空陣列是「全部遺失」，
    // 不可與失敗混為一談。
    if (remote === null) return;
    const { healthyById, brokenRows } = indexRemoteSubscriptions(
      remote,
      this.ctx.callbackUrlPrefix
    );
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
      if (!this.ctx.subscribedChannels.has(twitchChannelId)) continue;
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
  adoptHealthyRemoteSubscriptions(
    healthyById: Map<string, EventSubSubscription>,
    monitored: Set<string>,
    fetchStartedAt: number
  ): void {
    if (!this.ctx.callbackUrlPrefix) return;
    // 抓取開始前的撤銷記錄已反映在快照中，修剪避免 Map 只增不刪
    for (const [id, at] of this.ctx.revokedRemoteAt) {
      if (at < fetchStartedAt) this.ctx.revokedRemoteAt.delete(id);
    }
    const cache = (
      this.ctx.middleware as { _twitchSubscriptions?: Map<string, EventSubSubscription> } | null
    )?._twitchSubscriptions;
    for (const [remoteId, remoteSub] of healthyById) {
      const twitchChannelId = remoteId.split(".").pop() ?? "";
      if (
        !this.isAdoptableRemoteRow(remoteId, remoteSub, twitchChannelId, monitored, fetchStartedAt)
      )
        continue;
      const topic = remoteId.slice(0, remoteId.length - twitchChannelId.length - 1);
      const entryTopic = topic === "channel.update.v2" ? "channel.update" : topic;
      const entries = this.ctx.subscriptionObjects.get(twitchChannelId) ?? [];
      const entry = entries.find((e) => e.topic === entryTopic);
      const entryHasData =
        entry !== undefined &&
        (entry.subscription as { _twitchSubscriptionData?: unknown })._twitchSubscriptionData !==
          undefined;
      if (entryHasData) {
        // 已存活且遠端健康，先前建立失敗計數可清（topic 與 v2 兩種 key）
        this.ctx.createFailureRetries.delete(`${twitchChannelId}:${topic}`);
        this.ctx.createFailureRetries.delete(`${twitchChannelId}:${entryTopic}`);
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
        if (kept.length > 0) this.ctx.subscriptionObjects.set(twitchChannelId, kept);
        else this.ctx.subscriptionObjects.delete(twitchChannelId);
        this.ctx.addPendingTopic(twitchChannelId, entryTopic);
        logger.info(
          "TwurpleEventSub",
          `遠端已有健康訂閱，adopt 取代本地無 data entry：${entryTopic} ${hashLogId(twitchChannelId)}`
        );
      }
    }
  }

  // YM：健康列是否可 adopt（條件見 adoptHealthyRemoteSubscriptions）
  isAdoptableRemoteRow(
    remoteId: string,
    remoteSub: EventSubSubscription,
    twitchChannelId: string,
    monitored: Set<string>,
    fetchStartedAt: number
  ): boolean {
    if (remoteSub.status !== "enabled") return false;
    if (!monitored.has(twitchChannelId)) return false;
    if (!EVENTSUB_WRITES_SESSION && remoteId.startsWith("channel.update.")) return false;
    if (!this.ctx.callbackUrlPrefix) return false;
    if (!isOwnSubscriptionRow(remoteSub, this.ctx.callbackUrlPrefix, twitchChannelId)) return false;
    if ((this.ctx.revokedRemoteAt.get(remoteId) ?? 0) >= fetchStartedAt) return false;
    return !this.ctx.inFlightDeleteIds.has(remoteSub.id);
  }

  // XF：job 模式刪除遠端既有 channel.update 訂閱（WL）。只處理健康
  // 列，壞狀態列由 sweepBrokenRemoteSubscriptions 刪，避免同輪刪兩次。
  // 刪除成功才從 healthyById 移除並 stop 本地物件；失敗保留健康索引
  // （queueMissing 視存活不排 pending），下輪 reconcile 再試。
  async deleteJobModeChannelUpdateSubscriptions(
    apiClient: ApiClientWithEventSub,
    healthyById: Map<string, EventSubSubscription>,
    monitored: Set<string>
  ): Promise<void> {
    for (const [remoteId, remoteSub] of Array.from(healthyById)) {
      if (!remoteId.startsWith("channel.update.")) continue;
      const twitchChannelId = remoteId.split(".").pop() ?? "";
      if (!monitored.has(twitchChannelId)) continue;
      try {
        await this.ctx.deleteRemoteSubscription(apiClient, remoteSub.id);
        healthyById.delete(remoteId);
        this.subscriptions.stopSubscriptions(twitchChannelId, new Set(["channel.update"]));
        this.ctx.dropTwurpleSubscription(remoteId);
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
  async sweepBrokenRemoteSubscriptions(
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
        await this.ctx.deleteRemoteSubscription(apiClient, sub.id);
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
          this.ctx.dropTwurpleSubscription(remoteId);
        } catch {
          // 私有 API 不存在或改版時忽略；補訂 409 仍有既有重試路徑
        }
      }
      // 壞列已清，重置建立失敗計數，否則先前 409 累計達上限後
      // 下次暫時性失敗失去 60 秒快速補訂
      const topic = remoteId.slice(0, remoteId.length - twitchChannelId.length - 1);
      this.ctx.createFailureRetries.delete(`${twitchChannelId}:${topic}`);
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
  queueMissingRemoteTopics(
    twitchChannelId: string,
    healthyById: Map<string, EventSubSubscription>,
    failedBrokenIds: Set<string>
  ): void {
    const entries = this.ctx.subscriptionObjects.get(twitchChannelId) ?? [];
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
      const kept = (this.ctx.subscriptionObjects.get(twitchChannelId) ?? []).filter(
        (e) => e !== entry
      );
      if (kept.length > 0) this.ctx.subscriptionObjects.set(twitchChannelId, kept);
      else this.ctx.subscriptionObjects.delete(twitchChannelId);
      try {
        this.ctx.dropTwurpleSubscription(remoteId);
      } catch {
        // 私有 API 不存在或改版時忽略；補訂 409 仍有既有重試路徑
      }
      this.ctx.addPendingTopic(twitchChannelId, entry.topic);
    }
  }

  async runReconcile(): Promise<void> {
    // YM：遠端逾時熔斷以每輪 reconcile 為單位重置
    this.ctx.remoteTimeoutsThisReconcile = 0;
    try {
      const channels = await fetchMonitoredChannels();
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
        ...this.ctx.subscribedChannels,
        ...this.ctx.subscriptionObjects.keys(),
        ...this.ctx.pendingUnsubscribeChannels,
      ])) {
        if (monitored.has(twitchChannelId)) {
          this.ctx.pendingUnsubscribeChannels.delete(twitchChannelId);
        } else {
          await this.subscriptions.unsubscribeFromChannel(twitchChannelId);
        }
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "訂閱 reconcile 失敗", error);
    }
  }

  // YM：pending 中建立失敗達快速上限且距上次失敗未滿一個
  // reconcile 週期的 topic（本輪跳過、保留 pending）
  cappedPendingTopics(twitchChannelId: string, topics: Set<string>): Set<string> {
    const throttled = new Set<string>();
    for (const topic of topics) {
      const failure =
        this.ctx.createFailureRetries.get(`${twitchChannelId}:${topic}`) ??
        (topic === "channel.update"
          ? this.ctx.createFailureRetries.get(`${twitchChannelId}:channel.update.v2`)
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
  async processPendingTopicResubscribes(
    monitored: Set<string>,
    channelById: Map<string, MonitoredChannelRow>
  ): Promise<void> {
    for (const [twitchChannelId, pendingTopics] of Array.from(this.ctx.pendingTopicResubscribe)) {
      if (!monitored.has(twitchChannelId)) {
        this.ctx.pendingTopicResubscribe.delete(twitchChannelId);
        this.ctx.cheerForbiddenAt.delete(twitchChannelId);
        continue;
      }
      // 撤銷標記未過期時保留 pending，過期後 reconcile 再補訂，不丟棄
      if (this.ctx.isRevokedChannel(twitchChannelId)) continue;
      const channel = channelById.get(twitchChannelId);
      const cheerAuthorized = channel ? hasCheerAuthorization(channel) : false;
      // 已無 bits:read 授權證據的 cheer pending 直接丟棄，不再
      // 每小時重打必定 403 的訂閱；日後登入授權由
      // processMonitoredChannelSubscriptions 補訂。
      const topics = new Set(pendingTopics);
      if (!cheerAuthorized) topics.delete("channel.cheer");
      if (topics.size === 0) {
        this.ctx.pendingTopicResubscribe.delete(twitchChannelId);
        this.ctx.cheerForbiddenAt.delete(twitchChannelId);
        continue;
      }
      // cheer 403 後 1 小時內不重試（保留 pending）
      const cheerAt = this.ctx.cheerForbiddenAt.get(twitchChannelId);
      if (
        cheerAt &&
        Date.now() - cheerAt < 60 * 60 * 1000 &&
        topics.size === 1 &&
        topics.has("channel.cheer")
      ) {
        continue;
      }
      if (cheerAt && Date.now() - cheerAt >= 60 * 60 * 1000) {
        this.ctx.cheerForbiddenAt.delete(twitchChannelId);
      }
      // YM：建立失敗達快速上限（>5）的 topic 只准週期重試。其他頻道
      // 觸發的 60 秒 reconcile 不可連帶重打已達上限者（節流漏口），
      // 距上次失敗未滿一個 reconcile 週期者保留 pending 跳過本輪。
      // 頻道不在 subscribedChannels 時走全量補訂，不在此節流。
      if (this.ctx.subscribedChannels.has(twitchChannelId)) {
        const throttled = this.cappedPendingTopics(twitchChannelId, topics);
        if (throttled.size > 0) {
          for (const topic of throttled) topics.delete(topic);
          this.ctx.pendingTopicResubscribe.set(twitchChannelId, throttled);
          if (topics.size === 0) continue;
        } else {
          this.ctx.pendingTopicResubscribe.delete(twitchChannelId);
        }
      } else {
        this.ctx.pendingTopicResubscribe.delete(twitchChannelId);
      }
      // 頻道不在 subscribedChannels 時走全量補訂，不只補 pending topic
      if (this.ctx.subscribedChannels.has(twitchChannelId)) {
        await this.subscriptions.subscribeToChannel(
          twitchChannelId,
          undefined,
          topics,
          cheerAuthorized
        );
      } else {
        await this.subscriptions.subscribeToChannel(
          twitchChannelId,
          channel?.channelName,
          undefined,
          cheerAuthorized
        );
      }
    }
  }

  // XF：監控頻道訂閱迴圈（原 runReconcile 後段，整段搬移）。
  async processMonitoredChannelSubscriptions(channels: MonitoredChannelRow[]): Promise<void> {
    for (const channel of channels) {
      const cheerAuthorized = hasCheerAuthorization(channel);
      if (
        !this.ctx.subscribedChannels.has(channel.twitchChannelId) &&
        !this.ctx.isRevokedChannel(channel.twitchChannelId)
      ) {
        await this.subscriptions.subscribeToChannel(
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
        this.ctx.subscribedChannels.has(channel.twitchChannelId) &&
        !this.ctx.isRevokedChannel(channel.twitchChannelId) &&
        !this.ctx.pendingTopicResubscribe.get(channel.twitchChannelId)?.has("channel.cheer") &&
        !(this.ctx.subscriptionObjects.get(channel.twitchChannelId) ?? []).some(
          (entry) => entry.topic === "channel.cheer"
        )
      ) {
        const cheerAt = this.ctx.cheerForbiddenAt.get(channel.twitchChannelId);
        if (!cheerAt || Date.now() - cheerAt >= 60 * 60 * 1000) {
          await this.subscriptions.subscribeToChannel(
            channel.twitchChannelId,
            channel.channelName,
            new Set(["channel.cheer"]),
            true
          );
        }
      }
    }
  }
}
