// AEE（rescore-2 #1）：自 revenue.service 拆出，行為與原版完全相同。
// 收益公開型別集中於此，facade re-export，呼叫端零修改。

export interface SubscriptionStats {
  date: string;
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  totalSubscribers: number;
  estimatedRevenue: number;
}

export interface BitsStats {
  date: string;
  totalBits: number;
  estimatedRevenue: number;
  eventCount: number;
}

export interface RevenueOverview {
  subscriptions: {
    current: number;
    estimatedMonthlyRevenue: number;
    tier1: number;
    tier2: number;
    tier3: number;
  };
  bits: {
    totalBits: number;
    estimatedRevenue: number;
    eventCount: number;
  };
  totalEstimatedRevenue: number;
  // 查詢逾時時回最後一次成功的舊值並標記 stale；正常回應不帶此欄位
  stale?: true;
}

export type SubscriptionCounts = { total: number; tier1: number; tier2: number; tier3: number };

export interface TwurpleClientEntry {
  authProvider: unknown;
  apiClient: unknown;
  tokenId: string;
  refreshFingerprint: string | null;
  lastUsedAt: number;
}
