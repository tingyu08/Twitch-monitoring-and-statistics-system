// 第 6 輪審查 EX：統計端點的日期參數驗證共用工具。
// 原 isValidIsoDate 只在 streamer-stats.controller 內，viewer 端三個端點
// 只做 isNaN 檢查，負年份/超大年份等 JS 可解析的 ISO 擴充年份會一路
// 進到 Prisma/PostgreSQL 或 toISOString() 拋 RangeError，client 錯誤變 500。

/** 統計日期可接受的年份範圍（Twitch 2011 年成立，下限取 2000 已足夠寬鬆）。 */
export const STATS_YEAR_MIN = 2000;
export const STATS_YEAR_MAX = 2100;

/** 只驗格式：YYYY-MM-DD 且來回轉換一致（擋 2026-02-30 這種溢位日期）。 */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * 解析統計用日期參數：格式須為 YYYY-MM-DD 且年份在 STATS_YEAR_MIN–MAX，
 * 不合格回 null（呼叫端回 400）。
 *
 * 只驗格式不夠：0000-01-01 格式合法且來回一致，但 Prisma adapter-pg 把
 * Date 轉成文字送 PostgreSQL，年份 0 會送出 "0000-01-01 00:00:00"，
 * PG 沒有西元 0 年會報 out of range；9999-12-31 +1 天也會溢位成五位數年份。
 */
export function parseStatsDate(value: string): Date | null {
  if (!isValidIsoDate(value)) {
    return null;
  }
  const year = Number(value.slice(0, 4));
  if (year < STATS_YEAR_MIN || year > STATS_YEAR_MAX) {
    return null;
  }
  return new Date(`${value}T00:00:00.000Z`);
}

/** 已解析 Date 的年份是否在統計可接受範圍（service 層防禦用）。 */
export function isSupportedStatsYear(date: Date): boolean {
  const year = date.getUTCFullYear();
  return year >= STATS_YEAR_MIN && year <= STATS_YEAR_MAX;
}

/**
 * UTC 日期 key（YYYY-MM-DD）。所有以「日」為單位的統計／快照 key
 * 一律用 UTC，不可混本地時間（setHours/getDate）——以前靠映像
 * TZ=UTC 才碰巧正確，TZ 一改 key 就漂移一天。
 */
export function toUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** UTC 午夜起算（不改傳入的物件）。 */
export function startOfUtcDay(date: Date): Date {
  const start = new Date(date.getTime());
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

/** UTC 日曆日加減（不改傳入的物件；不用本地 setDate，避免 DST 漂移）。 */
export function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}
