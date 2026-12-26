// ADZ（rescore-2 #1）：跨 streamer 子模組共用的純函式（range 定義與
// 數值正規化）。不 import prisma，lint 自動把關。
import { addUtcDays, startOfUtcDay } from "../../utils/iso-date";
import { HourlyStatRange } from "../../types/db-values";

export function resolveRangeDays(range: string): number {
  if (range === HourlyStatRange.DAYS_7) return 7;
  if (range === HourlyStatRange.DAYS_90) return 90;
  return 30;
}

/**
 * ADQ（rescore-2 #7）：同頁 range（7d/30d/90d）統一定義——含今天共
 * days 個 UTC 日曆日（今天只到目前為止），cutoff 為今天 UTC 午夜
 * 往前 (days-1) 天。summary、每日 timeSeries、heatmap、game stats
 * 共用；同一時刻計算時總覽與每日圖場次數加總相等（兩者各自快取
 * 5 分鐘，可能短暫不同步），時數兩邊各自捨入到 0.1 小時、加總差
 * 最多 0.05 小時 × 天數（90d 為 4.5 小時）。舊版
 * summary/heatmap/game 用滾動視窗 now-days*24h，與每日圖對不上；
 * 新視窗平均短半天，上線後總覽數字一次性變小屬預期。week 粒度
 * 仍往前對齊週一（整週 bucket，涵蓋天數依星期幾而定），不在此定義內。
 */
export function rangeCutoffDate(now: Date, days: number): Date {
  return startOfUtcDay(addUtcDays(now, -(days - 1)));
}

export function toNumber(
  value: number | bigint | string | { toNumber?: () => number } | null | undefined
): number {
  // SUM(bigint) 回 numeric，Prisma 轉 Decimal 物件
  if (value && typeof value === "object" && typeof value.toNumber === "function") {
    const parsed = value.toNumber();
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}
