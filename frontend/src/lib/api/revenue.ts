import { getApiUrl } from "./getApiUrl";
import { fetchWithRefresh, httpClient, HttpClientError, resolveErrorMessage } from "./httpClient";

/**
 * 收益端點 API（第 6 輪審查 VQ / ARC-6）。
 *
 * 以前三個收益圖表與收益頁各自 useEffect + fetchWithRefresh 手寫抓取，
 * 現在集中在這裡，元件改用 useQuery/useMutation。URL 仍經 getApiUrl
 * （開發環境直連後端、生產走相對路徑），與遷移前一致。
 *
 * 逾時：後端收益查詢逾時是 25 秒回 504 QUERY_TIMEOUT，httpClient 預設
 * 15 秒會先斷線、把 504 誤報成一般失敗，所以查詢給 30 秒；同步後端
 * 整體上限 60 秒，給 70 秒。
 */
const REVENUE_QUERY_TIMEOUT_MS = 30_000;
const REVENUE_SYNC_TIMEOUT_MS = 70_000;

/** 收益 query key；同步成功後以 ["streamer", "revenue"] 前綴失效重抓。 */
export const revenueKeys = {
  all: ["streamer", "revenue"] as const,
  overview: ["streamer", "revenue", "overview"] as const,
  subscriptions: (days: number) => ["streamer", "revenue", "subscriptions", days] as const,
  bits: (days: number) => ["streamer", "revenue", "bits", days] as const,
  topSupporters: (limit: number) => ["streamer", "revenue", "top-supporters", limit] as const,
};

/**
 * 收益圖表共用 query 選項：retry:false 保持遷移前「失敗直接顯示
 * 錯誤、不自動重試」；stale（30 秒）後掛載重驗證比照儀表板圖表。
 */
export const revenueQueryOptions = {
  staleTime: 30_000,
  refetchOnMount: true,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

export interface RevenueOverviewData {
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
  // 後端查詢逾時時回最後一次成功的舊值並標 stale: true
  stale?: boolean;
}

export interface SubscriptionRevenueDataPoint {
  date: string;
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  totalSubscribers: number;
  estimatedRevenue: number;
}

export interface BitsRevenueDataPoint {
  date: string;
  totalBits: number;
  estimatedRevenue: number;
  eventCount: number;
}

export interface TopSupporter {
  userName: string;
  totalBits: number;
  eventCount: number;
}

export function getRevenueOverview(signal?: AbortSignal): Promise<RevenueOverviewData> {
  return httpClient<RevenueOverviewData>(getApiUrl("/api/streamer/revenue/overview"), {
    signal,
    timeout: REVENUE_QUERY_TIMEOUT_MS,
  });
}

export function getRevenueSubscriptions(
  days: number,
  signal?: AbortSignal
): Promise<SubscriptionRevenueDataPoint[]> {
  return httpClient<SubscriptionRevenueDataPoint[]>(
    getApiUrl(`/api/streamer/revenue/subscriptions?days=${days}`),
    { signal, timeout: REVENUE_QUERY_TIMEOUT_MS }
  );
}

export function getRevenueBits(
  days: number,
  signal?: AbortSignal
): Promise<BitsRevenueDataPoint[]> {
  return httpClient<BitsRevenueDataPoint[]>(getApiUrl(`/api/streamer/revenue/bits?days=${days}`), {
    signal,
    timeout: REVENUE_QUERY_TIMEOUT_MS,
  });
}

export function getTopSupporters(limit = 5, signal?: AbortSignal): Promise<TopSupporter[]> {
  return httpClient<TopSupporter[]>(
    getApiUrl(`/api/streamer/revenue/top-supporters?limit=${limit}`),
    {
      signal,
      timeout: REVENUE_QUERY_TIMEOUT_MS,
    }
  );
}

/**
 * 觸發收益同步。失敗時拋 HttpClientError（帶 status/code/details），
 * 頁面依此分流 toast 訊息，與遷移前讀 res.json() 的判斷一致。
 */
export function syncRevenue(): Promise<unknown> {
  return httpClient(getApiUrl("/api/streamer/revenue/sync"), {
    method: "POST",
    timeout: REVENUE_SYNC_TIMEOUT_MS,
  });
}

/** 匯出報表檔案（blob 下載，不走 httpClient 的 JSON 解析）。 */
export async function exportRevenue(format: "csv" | "pdf", days: number): Promise<Blob> {
  const res = await fetchWithRefresh(
    getApiUrl(`/api/streamer/revenue/export?format=${format}&days=${days}`),
    { credentials: "include" }
  );
  if (!res.ok) {
    // VV（ERR-4）：原丟 plain Error("Export failed") 遺失 status/code，
    // 頁面 toast 只能顯示英文。改帶 HttpClientError 供在地化對應。
    const data: unknown =
      typeof res.json === "function" ? await res.json().catch(() => null) : null;
    const code =
      data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string"
        ? (data as { code: string }).code
        : undefined;
    throw new HttpClientError(resolveErrorMessage(data, res.status), res.status, undefined, {
      code,
    });
  }
  return res.blob();
}
