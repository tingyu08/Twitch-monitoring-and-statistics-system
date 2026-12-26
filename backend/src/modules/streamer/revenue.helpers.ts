import { withTimeout } from "../../utils/timeout.utils";

// AEE（rescore-2 #1）：自 revenue.service 拆出，行為與原版完全相同。
// 日期小工具與查詢逾時純函式；facade 以同名 private 方法委派，
// 既有測試的 spy（withQueryTimeout）與 maxDateKey 存取行為不變。

// 逾時統一丟這個 message，controller 依此回 504
export const REVENUE_QUERY_TIMEOUT = "QUERY_TIMEOUT";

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
  // VW（QUA-7）：內部統一 withTimeout；facade 方法名保留（測試 spy）。
  // 逾時丟 TimeoutError 但 message 仍為 QUERY_TIMEOUT，catch 以 message 判斷不變。
  return withTimeout(operation(), timeoutMs, REVENUE_QUERY_TIMEOUT);
}
