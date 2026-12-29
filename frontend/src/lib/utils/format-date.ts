/**
 * 日期顯示工具
 *
 * 後端給的日期是 UTC 的 `YYYY-MM-DD`；用 `new Date()` 再取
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

/**
 * 守衛只驗日期欄位型別（壞字串放行，Date.parse 守衛會為單筆
 * 壞日期擋掉整個區塊，且接受非 ISO 格式語意不一致，不加）；
 * 呈現層統一在此擋 Invalid Date。非字串一律拒絕：
 * new Date(null) 是 1970、new Date(0) 亦然，會印看似正常的假日期。
 */
export function parseDateOrNull(value: unknown): Date | null {
  if (typeof value !== "string" || !value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * 日期欄位顯示，壞值回 "-"（與 MessageStatsSummary/
 * TrackingDaysCard 既有空值一致，不回顯任意長的原始壞字串）。
 * timeZone 由呼叫端依欄位語意決定（純日期欄位傳 "UTC" 避免
 * UTC 以西少一天，完整時間戳不傳、以本地日期顯示），與改版前
 * 各路徑 toLocaleDateString 參數逐一相同，正常顯示不變。
 */
export function formatDateOrDash(value: unknown, locale: string, timeZone?: string): string {
  const date = parseDateOrNull(value);
  if (!date) {
    return "-";
  }
  return date.toLocaleDateString(locale, timeZone ? { timeZone } : undefined);
}

/**
 * 本地 24 小時制「時:分」，壞值回空字串。圖表座標軸與提示框
 * 共用此函式，兩處才不會一個本地、一個原始 UTC 字串差數小時；
 * 採樣點不在整點，必須帶分鐘，否則同一小時的點標籤相同。
 * 不隨語系變：軸與提示框逐字一致優先於語系慣例。
 */
export function formatLocalTime(value: unknown): string {
  const date = parseDateOrNull(value);
  if (!date) {
    return "";
  }
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
