import { RevenueBitsDailyAgg } from "./revenue-bits-agg.service";
import { RevenueStats } from "./revenue-stats.service";
import { RevenueSubscriptionSync } from "./revenue-subscription-sync.service";
import { RevenueTwurpleClients } from "./revenue-twurple-clients";
import type { BitsStats, RevenueOverview, SubscriptionStats } from "./revenue.types";

export { REVENUE_QUERY_TIMEOUT } from "./revenue.helpers";
export type { BitsStats, RevenueOverview, SubscriptionStats } from "./revenue.types";

/**
 * 收益服務 facade：實作已依職責拆到同目錄
 * 模組，本檔保留 RevenueService 公開 API 與單例，呼叫端零修改；內部
 * 模組不得 import 本檔（避免循環，測試 mock 的也是本檔）。
 * - revenue-bits-agg.service：cheer_daily_agg 日聚合刷新與鎖
 * - revenue-twurple-clients：per-streamer Twurple ApiClient 快取
 * - revenue-subscription-sync.service：訂閱快照同步與訂閱抓取計數
 * - revenue-stats.service：訂閱/Bits 趨勢、總覽、Top 贊助者、prewarm
 * - revenue.helpers / revenue.types：共用純函式、公開型別
 * 跨元件呼叫經 callbacks 直接接到所屬元件。
 */
export class RevenueService {
  private readonly bitsAgg: RevenueBitsDailyAgg;
  private readonly twurple: RevenueTwurpleClients;
  private readonly sync: RevenueSubscriptionSync;
  private readonly stats: RevenueStats;

  constructor() {
    this.bitsAgg = new RevenueBitsDailyAgg();
    this.twurple = new RevenueTwurpleClients();
    this.sync = new RevenueSubscriptionSync(this.twurple);
    this.stats = new RevenueStats({
      ensureBitsDailyAggFresh: (streamerId, startDateKey) =>
        this.bitsAgg.ensureBitsDailyAggFresh(streamerId, startDateKey),
    });
    this.twurple.startTwurpleCleanupTimer();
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
    limit: number = 10,
    days: number = 30
  ): Promise<Array<{ userName: string; totalBits: number; eventCount: number }>> {
    return this.stats.getTopSupporters(streamerId, limit, days);
  }
}

export const revenueService = new RevenueService();
