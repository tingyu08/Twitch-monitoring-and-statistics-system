import { RevenueBitsDailyAgg } from "./revenue-bits-agg.service";
import { maxDateKey, withRevenueQueryTimeout } from "./revenue.helpers";
import { RevenueStats } from "./revenue-stats.service";
import { RevenueSubscriptionSync } from "./revenue-subscription-sync.service";
import { RevenueTwurpleClients } from "./revenue-twurple-clients";
import type {
  BitsStats,
  RevenueOverview,
  SubscriptionCounts,
  SubscriptionStats,
  TwurpleClientEntry,
} from "./revenue.types";

export { REVENUE_QUERY_TIMEOUT } from "./revenue.helpers";
export type { BitsStats, RevenueOverview, SubscriptionStats } from "./revenue.types";

/**
 * 收益服務 facade（AEE，rescore-2 #1 拆分）：實作已依職責拆到同目錄
 * 模組，本檔保留 RevenueService 公開 API 與單例，呼叫端零修改；內部
 * 模組不得 import 本檔（避免循環，測試 mock 的也是本檔）。
 * - revenue-bits-agg.service：cheer_daily_agg 日聚合刷新與鎖
 * - revenue-twurple-clients：per-streamer Twurple ApiClient 快取
 * - revenue-subscription-sync.service：訂閱快照同步與訂閱抓取計數
 * - revenue-stats.service：訂閱/Bits 趨勢、總覽、Top 贊助者、prewarm
 * - revenue.helpers / revenue.types：共用純函式、公開型別
 * 跨元件與有 spy 的呼叫經 callbacks 回本檔 this.xxx 同步動態分派、
 * 欄位以 accessor 委派元件，既有測試的 private 存取與 spy 行為不變。
 */
export class RevenueService {
  private readonly bitsAgg: RevenueBitsDailyAgg;
  private readonly twurple: RevenueTwurpleClients;
  private readonly sync: RevenueSubscriptionSync;
  private readonly stats: RevenueStats;

  constructor() {
    this.bitsAgg = new RevenueBitsDailyAgg({
      refreshBitsDailyAgg: (streamerId, startDateKey, isExpired) =>
        this.refreshBitsDailyAgg(streamerId, startDateKey, isExpired),
      getLatestBitsDailyAggDateKey: (streamerId) => this.getLatestBitsDailyAggDateKey(streamerId),
    });
    this.twurple = new RevenueTwurpleClients({
      cleanupTwurpleClients: (now) => this.cleanupTwurpleClients(now),
    });
    this.sync = new RevenueSubscriptionSync(
      {
        _syncSubscriptionSnapshotInner: (streamerId) =>
          this._syncSubscriptionSnapshotInner(streamerId),
        fetchSubscriptionsWithTwurple: (broadcasterId, tokenData) =>
          this.fetchSubscriptionsWithTwurple(broadcasterId, tokenData),
      },
      this.twurple
    );
    this.stats = new RevenueStats({
      withQueryTimeout: (operation, timeoutMs) => this.withQueryTimeout(operation, timeoutMs),
      ensureBitsDailyAggFresh: (streamerId, startDateKey) =>
        this.ensureBitsDailyAggFresh(streamerId, startDateKey),
    });
    this.startTwurpleCleanupTimer();
  }

  // ---- 欄位 accessor 委派（測試直接讀寫行為不變）----
  private get bitsDailyAggRefreshLocks(): Map<string, Promise<void>> {
    return this.bitsAgg.bitsDailyAggRefreshLocks;
  }

  private get twurpleClients(): Map<string, TwurpleClientEntry> {
    return this.twurple.twurpleClients;
  }

  private set twurpleClients(value: Map<string, TwurpleClientEntry>) {
    this.twurple.twurpleClients = value;
  }

  private get twurpleClientTtlMs(): number {
    return this.twurple.twurpleClientTtlMs;
  }

  private get twurpleClientMaxEntries(): number {
    return this.twurple.twurpleClientMaxEntries;
  }

  private set twurpleClientMaxEntries(value: number) {
    this.twurple.twurpleClientMaxEntries = value;
  }

  private get twurpleCleanupIntervalMs(): number {
    return this.twurple.twurpleCleanupIntervalMs;
  }

  private set twurpleCleanupIntervalMs(value: number) {
    this.twurple.twurpleCleanupIntervalMs = value;
  }

  private get twurpleCleanupTimer(): NodeJS.Timeout | null {
    return this.twurple.twurpleCleanupTimer;
  }

  private set twurpleCleanupTimer(value: NodeJS.Timeout | null) {
    this.twurple.twurpleCleanupTimer = value;
  }

  // ---- private 委派（方法名保留，既有測試 spy/存取不變）----
  private startTwurpleCleanupTimer(): void {
    this.twurple.startTwurpleCleanupTimer();
  }

  private cleanupTwurpleClients(now = Date.now()): void {
    this.twurple.cleanupTwurpleClients(now);
  }

  private maxDateKey(a: string, b: string): string {
    return maxDateKey(a, b);
  }

  private async withQueryTimeout<T>(operation: () => Promise<T>, timeoutMs = 20000): Promise<T> {
    return withRevenueQueryTimeout(operation, timeoutMs);
  }

  private async runBitsDailyAggWithRetry(
    operationName: string,
    operation: () => Promise<void>,
    isExpired?: () => boolean
  ): Promise<void> {
    return this.bitsAgg.runBitsDailyAggWithRetry(operationName, operation, isExpired);
  }

  private async withBitsDailyAggRefreshLock(
    lockKey: string,
    operation: (isExpired: () => boolean) => Promise<void>
  ): Promise<void> {
    return this.bitsAgg.withBitsDailyAggRefreshLock(lockKey, operation);
  }

  private async refreshBitsDailyAgg(
    streamerId: string,
    startDateKey: string,
    isExpired?: () => boolean
  ): Promise<void> {
    return this.bitsAgg.refreshBitsDailyAgg(streamerId, startDateKey, isExpired);
  }

  private async getLatestBitsDailyAggDateKey(streamerId: string): Promise<string | null> {
    return this.bitsAgg.getLatestBitsDailyAggDateKey(streamerId);
  }

  private async ensureBitsDailyAggFresh(streamerId: string, startDateKey: string): Promise<void> {
    return this.bitsAgg.ensureBitsDailyAggFresh(streamerId, startDateKey);
  }

  private async _syncSubscriptionSnapshotInner(streamerId: string): Promise<void> {
    return this.sync._syncSubscriptionSnapshotInner(streamerId);
  }

  private async fetchSubscriptionsWithTwurple(
    broadcasterId: string,
    tokenData: import("../../types/twitch.types").TwitchTokenData
  ): Promise<SubscriptionCounts> {
    return this.sync.fetchSubscriptionsWithTwurple(broadcasterId, tokenData);
  }

  // ---- 公開 API ----
  async prewarmRevenueCache(streamerId: string): Promise<void> {
    await Promise.allSettled([
      this.getRevenueOverview(streamerId),
      this.getSubscriptionStats(streamerId, 30),
      this.getBitsStats(streamerId, 30),
    ]);
  }

  async syncSubscriptionSnapshot(streamerId: string): Promise<void> {
    return this.sync.syncSubscriptionSnapshot(streamerId);
  }

  async getSubscriptionStats(streamerId: string, days: number = 30): Promise<SubscriptionStats[]> {
    return this.stats.getSubscriptionStats(streamerId, days);
  }

  async getBitsStats(streamerId: string, days: number = 30): Promise<BitsStats[]> {
    return this.stats.getBitsStats(streamerId, days);
  }

  async getRevenueOverview(streamerId: string): Promise<RevenueOverview> {
    return this.stats.getRevenueOverview(streamerId);
  }

  async getTopSupporters(
    streamerId: string,
    limit: number = 10
  ): Promise<Array<{ userName: string; totalBits: number; eventCount: number }>> {
    return this.stats.getTopSupporters(streamerId, limit);
  }
}

export const revenueService = new RevenueService();
