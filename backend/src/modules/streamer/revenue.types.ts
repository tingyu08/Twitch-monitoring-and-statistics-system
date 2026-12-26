// 自 revenue.service 拆出，行為與原版完全相同。
// 收益公開型別集中於此，facade re-export，呼叫端零修改。
// DTO 以 zod schema 為單一來源、型別由 schema 推導；
// 快取讀回（Redis JSON）用同一 schema 驗證，形狀不漂移。
import { z } from "zod";

export const subscriptionStatsSchema = z.object({
  date: z.string(),
  tier1Count: z.number(),
  tier2Count: z.number(),
  tier3Count: z.number(),
  totalSubscribers: z.number(),
  estimatedRevenue: z.number(),
});
export type SubscriptionStats = z.infer<typeof subscriptionStatsSchema>;

export const bitsStatsSchema = z.object({
  date: z.string(),
  totalBits: z.number(),
  estimatedRevenue: z.number(),
  eventCount: z.number(),
});
export type BitsStats = z.infer<typeof bitsStatsSchema>;

export const revenueOverviewSchema = z.object({
  subscriptions: z.object({
    current: z.number(),
    estimatedMonthlyRevenue: z.number(),
    tier1: z.number(),
    tier2: z.number(),
    tier3: z.number(),
  }),
  bits: z.object({
    totalBits: z.number(),
    estimatedRevenue: z.number(),
    eventCount: z.number(),
  }),
  totalEstimatedRevenue: z.number(),
  // 查詢逾時時回最後一次成功的舊值並標記 stale；正常回應不帶此欄位
  stale: z.literal(true).exactOptional(),
});
export type RevenueOverview = z.infer<typeof revenueOverviewSchema>;

export type SubscriptionCounts = { total: number; tier1: number; tier2: number; tier3: number };

export interface TwurpleClientEntry {
  authProvider: unknown;
  apiClient: unknown;
  tokenId: string;
  refreshFingerprint: string | null;
  lastUsedAt: number;
}
