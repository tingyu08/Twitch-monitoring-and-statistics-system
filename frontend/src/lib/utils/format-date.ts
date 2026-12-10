/**
 * 日期顯示工具
 *
 * 第 3 輪審查 L1：後端給的日期是 UTC 的 `YYYY-MM-DD`；用 `new Date()` 再取
 * 本地時間 getMonth()/getDate() 會在 UTC 以西的時區少一天。直接切字串，
 * 不建 Date 物件，任何時區都一樣（與 BitsStats、SubscriptionStats、
 * ViewerTrendsChart 既有的 `value.slice(5)` 寫法一致）。
 */

/**
 * 把 `YYYY-MM-DD`（或前綴是它的完整 ISO 字串）顯示成 `M/D`。
 * 格式不符時原樣回傳（recharts 偶爾會傳入非字串的值，不檢查會切出亂碼）。
 */
export function formatMonthDay(value: string): string {
  if (typeof value !== "string") {
    return "";
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) {
    return value;
  }
  return `${Number(match[2])}/${Number(match[3])}`;
}
