import { withTimeout } from "../../utils/timeout.utils";

// 自 revenue.service 拆出，行為與原版完全相同。
// 日期小工具與查詢逾時純函式。

// 逾時錯誤碼，controller/service 以 TimeoutError.code 判斷回 504，
// 不再比對 message 文案（message 維持同字串供 log/既有斷言）。
export const REVENUE_QUERY_TIMEOUT = "QUERY_TIMEOUT";

// 訂閱快照存的是月費率（當日訂閱數 × 每月分成），期間收益以
// 30 天為一個月折算：30 天係數剛好 1，90 天即 3 個月。放 helpers
// 而非 revenue.config：匯出/controller 測試整包 mock config，
// 常數放那裡會變 undefined 算出 NaN。
export const DAYS_PER_REVENUE_MONTH = 30;

/**
 * 期間訂閱收益估計：快照月費率平均 × days/30。快照是月費率取樣
 * 不是日收益（直接加總放大約 30 倍）；缺同步日不當 0 收益
 * （逐日加總/30 會把同步中斷算成沒收入），改以平均外推並由
 * 呼叫端印覆蓋率——資料分不出「沒同步」與「還沒開通訂閱」。
 * 期間內無快照回 null（未知、不是 0）：拿期間外的過期費率
 * 外推會放大成頭條數字。金額 NULL 當 0（與 PDF 口徑一致，
 * 不用 aggregate _avg 略過 NULL）。先進位到分，印出的分項
 * 相加才等於總額。PDF（Last N Days）與總覽本月至今共用，
 * 同一天數兩邊總額一致。
 */
export function estimatePeriodSubscriptionRevenue(
  snapshots: ReadonlyArray<{ estimatedRevenue: number | null }>,
  days: number
): number | null {
  if (snapshots.length === 0) return null;
  const averageMonthlyRate =
    snapshots.reduce((sum, snap) => sum + (snap.estimatedRevenue ?? 0), 0) / snapshots.length;
  return Math.round(((averageMonthlyRate * days) / DAYS_PER_REVENUE_MONTH) * 100) / 100;
}

export function maxDateKey(a: string, b: string): string {
  return a > b ? a : b;
}

// 以前丟 DB_QUERY_TIMEOUT 再被各 getter 吞成 [] / 全 0 並寫進快取，
// controller 的 504永遠到不了。改丟 QUERY_TIMEOUT 且不吞，getOrSetWithTags
// 的 factory reject 時不會寫快取。
export async function withRevenueQueryTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs = 20000
): Promise<T> {
  // 內部統一 withTimeout。
  return withTimeout(operation(), timeoutMs, REVENUE_QUERY_TIMEOUT, REVENUE_QUERY_TIMEOUT);
}
