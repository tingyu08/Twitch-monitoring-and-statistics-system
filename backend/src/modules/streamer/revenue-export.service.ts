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

export async function getRevenueCsvExportData(
  streamerId: string,
  days: number
): Promise<RevenueCsvExportData> {
  const BATCH_SIZE = 50;

  // N 天含今天共 N 個日曆日，與 PDF/service 口徑一致
  const startDateOnly = startOfUtcDay(addUtcDays(new Date(), -(days - 1)));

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
