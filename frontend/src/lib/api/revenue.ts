import { getApiUrl } from "./getApiUrl";
import type { components } from "./openapi-types";
import {
  fetchWithRefresh,
  httpClient,
  HttpClientError,
  RequestTimeoutError,
  resolveErrorMessage,
} from "./httpClient";
import { isRecord, isRecordArray, optionalBoolean, optionalNumber } from "./response-guards";

/**
 * 收益端點 API（第 6 輪審查 VQ / ARC-6）。
 *
 * 以前三個收益圖表與收益頁各自 useEffect + fetchWithRefresh 手寫抓取，
 * 現在集中在這裡，元件改用 useQuery/useMutation。URL 仍經 getApiUrl
 * （開發環境直連後端、生產走相對路徑），與遷移前一致。
 *
 * 逾時：後端收益查詢（含 top-supporters）25 秒回 504 QUERY_TIMEOUT，
 * httpClient 預設 15 秒會先斷線、把 504 誤報成一般失敗，所以查詢
 * 給 30 秒；同步 controller 預設 25 秒回 504（env 可調、service
 * 內層 60 秒），給 70 秒涵蓋調高情境。
 */
const REVENUE_QUERY_TIMEOUT_MS = 30_000;
const REVENUE_SYNC_TIMEOUT_MS = 70_000;
// ABR：匯出 blob 下載逾時（PDF 資料查詢上限 25 秒+串流產生+傳輸）。
// ABV 不隨 viewer zip 放寬到 180 秒：收益檔案小（PDF 天數/列數有
// 上限、CSV 每天一列），超過 60 秒只可能是卡住，多等無益。
const REVENUE_EXPORT_TIMEOUT_MS = 60_000;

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

/**
 * WQ（TEST-7/TYP-2 殘餘）：型別由 openapi.yaml 產生（見 streamer.ts
 * 說明），本檔保留前端名稱別名。overview 與後端共用 fixture
 * （docs/technical/api/fixtures/revenue-overview.json）由合約測試鎖住。
 */
type Schemas = components["schemas"];

export type RevenueOverviewData = Schemas["RevenueOverview"];
export type SubscriptionRevenueDataPoint = Schemas["SubscriptionRevenuePoint"];
export type BitsRevenueDataPoint = Schemas["BitsRevenuePoint"];
export type TopSupporter = Schemas["TopSupporter"];

/**
 * ZQ（TYP-4）：收益回應守衛。overview 錨點為 subscriptions/bits
 * 巢狀物件與 totalEstimatedRevenue，形狀錯誤以前在 render 時爆掉
 * 或顯示假零；陣列端點只驗陣列與每筆物件（子集 mock 相容）。
 */
export function isRevenueOverview(data: unknown): data is RevenueOverviewData {
  if (!isRecord(data)) return false;
  const subs = data.subscriptions;
  const bits = data.bits;
  return (
    (isRecord(subs) || isRecord(bits) || typeof data.totalEstimatedRevenue === "number") &&
    (subs === undefined || isRecord(subs)) &&
    (bits === undefined || isRecord(bits)) &&
    optionalNumber(data, "totalEstimatedRevenue") &&
    optionalBoolean(data, "stale")
  );
}

export function isSubscriptionRevenueArray(data: unknown): data is SubscriptionRevenueDataPoint[] {
  return isRecordArray(data);
}

export function isBitsRevenueArray(data: unknown): data is BitsRevenueDataPoint[] {
  return isRecordArray(data);
}

export function isTopSupporterArray(data: unknown): data is TopSupporter[] {
  return isRecordArray(data);
}

export function getRevenueOverview(signal?: AbortSignal): Promise<RevenueOverviewData> {
  return httpClient<RevenueOverviewData>(getApiUrl("/api/streamer/revenue/overview"), {
    signal,
    timeout: REVENUE_QUERY_TIMEOUT_MS,
    validate: isRevenueOverview,
  });
}

export function getRevenueSubscriptions(
  days: number,
  signal?: AbortSignal
): Promise<SubscriptionRevenueDataPoint[]> {
  return httpClient<SubscriptionRevenueDataPoint[]>(
    getApiUrl(`/api/streamer/revenue/subscriptions?days=${days}`),
    { signal, timeout: REVENUE_QUERY_TIMEOUT_MS, validate: isSubscriptionRevenueArray }
  );
}

export function getRevenueBits(
  days: number,
  signal?: AbortSignal
): Promise<BitsRevenueDataPoint[]> {
  return httpClient<BitsRevenueDataPoint[]>(getApiUrl(`/api/streamer/revenue/bits?days=${days}`), {
    signal,
    timeout: REVENUE_QUERY_TIMEOUT_MS,
    validate: isBitsRevenueArray,
  });
}

export function getTopSupporters(limit = 5, signal?: AbortSignal): Promise<TopSupporter[]> {
  return httpClient<TopSupporter[]>(
    getApiUrl(`/api/streamer/revenue/top-supporters?limit=${limit}`),
    {
      signal,
      timeout: REVENUE_QUERY_TIMEOUT_MS,
      validate: isTopSupporterArray,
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

/**
 * 匯出報表檔案（blob 下載，不走 httpClient 的 JSON 解析）。
 * ABR：自帶逾時 signal 而不用 fetchWithRefresh 預設逾時——逾時
 * reject 的 DOMException（數字 code 23、無 status）經
 * useApiErrorMessage 會落 generic 而非 timeout 文案，須在此轉
 * RequestTimeoutError；blob 在 fetchWithRefresh 回傳後才讀，
 * 轉換要包住整段（含 res.blob()），不能只包 fetch 階段。
 * 以 signal.aborted 判斷逾時、不看 error.name（讀 blob 中斷
 * 各瀏覽器丟 TimeoutError/AbortError 不一）。
 */
export async function exportRevenue(format: "csv" | "pdf", days: number): Promise<Blob> {
  const signal = AbortSignal.timeout(REVENUE_EXPORT_TIMEOUT_MS);
  try {
    const res = await fetchWithRefresh(
      getApiUrl(`/api/streamer/revenue/export?format=${format}&days=${days}`),
      { credentials: "include", signal }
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
    return await res.blob();
  } catch (error) {
    // 已拿到 HTTP 錯誤回應（HttpClientError）不被逾時蓋掉：
    // signal 可能在讀錯誤 body 期間到期，status/code 仍是真因。
    if (signal.aborted && !(error instanceof HttpClientError)) {
      throw new RequestTimeoutError();
    }
    throw error;
  }
}
