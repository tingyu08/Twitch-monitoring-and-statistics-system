/**
 * Revenue Export Service（WG / ARC-1）
 * CSV 匯出的資料查詢，自 revenue.controller 移出。查詢原樣保留
 * （cheer_events 原始表即時聚合＋訂閱快照分批、無快取、全部讀完
 * 才回傳），不改走 getBitsStats/getSubscriptionStats：那會引入
 * 快取舊值、cheer_daily_agg 口徑與 LIMIT 截斷，改變匯出行為；
 * 兩口徑的對帳由 revenue-stats.pg.test 鎖住，統一留後續批次。
 * 不併入 revenueService：controller 測試整支 mock 它，獨立檔案
 * 讓既有 CSV 測試以 prisma mock 原樣驗證行為不變。
 */

import { prisma } from "../../db/prisma";
import { addUtcDays, startOfUtcDay } from "../../utils/iso-date";

export interface RevenueCsvSubscriptionRow {
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  totalSubscribers: number;
  estimatedRevenue: number | null;
}

export interface RevenueCsvExportData {
  bitsByDate: Map<string, { totalBits: number; eventCount: number }>;
  subsByDate: Map<string, RevenueCsvSubscriptionRow[]>;
}

// ZM：同 streamer 同起始日 in-flight 去重（比照 syncInFlight）。
// controller 外層 25 秒逾時不取消底層查詢；無去重時穩定超過
// 25 秒的匯出每次重試都從零開始、永遠 504，且被放棄的查詢
// 疊加佔連線池（匯出限流 10 次/15 分、池 max 10）。併入同一
// promise 後重試等的是同一查詢的剩餘時間。查詢只有下界，
// 起始日相同結果相同（跨 UTC 午夜同起始日亦然）。回傳的 Map
// 由併入者共用、只讀。跨實例不去重，靠匯出限流兜底。
const csvExportInFlight = new Map<string, Promise<RevenueCsvExportData>>();

export function getRevenueCsvExportData(
  streamerId: string,
  days: number
): Promise<RevenueCsvExportData> {
  // N 天含今天共 N 個日曆日，與 PDF/service 口徑一致
  const startDateOnly = startOfUtcDay(addUtcDays(new Date(), -(days - 1)));
  const key = `${streamerId}:${startDateOnly.toISOString()}`;

  let inner = csvExportInFlight.get(key);
  if (!inner) {
    inner = loadRevenueCsvExportData(streamerId, startDateOnly).finally(() => {
      if (csvExportInFlight.get(key) === inner) {
        csvExportInFlight.delete(key);
      }
    });
    csvExportInFlight.set(key, inner);
  }
  return inner;
}

async function loadRevenueCsvExportData(
  streamerId: string,
  startDateOnly: Date
): Promise<RevenueCsvExportData> {
  const BATCH_SIZE = 50;

  // 先把資料全部讀完才寫 header/BOM。以前先 write 再查 DB，
  // DB 出錯時使用者拿到 200 的殘缺 CSV（只有標題列），看起來像沒有收益。
  // MAX_DAYS=365、訂閱快照每天至多一列，全部載入最多約 365 列，記憶體無虞。
  const bitsByDate = new Map<string, { totalBits: number; eventCount: number }>();
  const bitsResults = await prisma.$queryRaw<
    Array<{ date: string | Date; totalBits: bigint; eventCount: bigint }>
  >`
    SELECT
      to_char("cheeredDate", 'YYYY-MM-DD') as date,
      SUM(bits) as "totalBits",
      COUNT(*) as "eventCount"
    FROM cheer_events
    WHERE "streamerId" = ${streamerId}
      AND "cheeredDate" >= ${startDateOnly.toISOString()}
    GROUP BY to_char("cheeredDate", 'YYYY-MM-DD')
    ORDER BY date ASC
  `;

  for (const row of bitsResults) {
    const dateKey =
      row.date instanceof Date
        ? row.date.toISOString().split("T")[0]
        : String(row.date).split("T")[0];
    // 同日多列累加，不覆寫
    const existing = bitsByDate.get(dateKey);
    bitsByDate.set(dateKey, {
      totalBits: (existing?.totalBits ?? 0) + Number(row.totalBits),
      eventCount: (existing?.eventCount ?? 0) + Number(row.eventCount),
    });
  }

  // 分批讀取訂閱快照（全部讀完才開始寫出）
  const subsByDate = new Map<string, RevenueCsvSubscriptionRow[]>();
  let offset = 0;
  let hasMore = true;

  while (hasMore) {
    const subs = await prisma.subscriptionSnapshot.findMany({
      where: {
        streamerId,
        snapshotDate: { gte: startDateOnly },
      },
      orderBy: { snapshotDate: "asc" },
      skip: offset,
      take: BATCH_SIZE,
    });

    for (const sub of subs) {
      const dateStr = sub.snapshotDate.toISOString().split("T")[0];
      const rows = subsByDate.get(dateStr) ?? [];
      rows.push(sub);
      subsByDate.set(dateStr, rows);
    }

    hasMore = subs.length === BATCH_SIZE;
    offset += BATCH_SIZE;
  }

  return { bitsByDate, subsByDate };
}
