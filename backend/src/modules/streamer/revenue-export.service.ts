/**
 * Revenue Export Service
 * CSV 匯出的資料查詢，自 revenue.controller 移出。查詢原樣保留
 * （cheer_events 原始表即時聚合＋訂閱快照分批、無快取、全部讀完
 * 才回傳），不改走 getBitsStats/getSubscriptionStats：那會引入
 * 快取舊值、cheer_daily_agg 口徑與 LIMIT 截斷，改變匯出行為；
 * 兩口徑尚未統一，對帳由 revenue-stats.pg.test 鎖住。
 * 不併入 revenueService：controller 測試整支 mock 它，獨立檔案
 * 讓既有 CSV 測試以 prisma mock 原樣驗證行為不變。
 */

import { toUtcDateKey, addUtcDays, startOfUtcDay } from "../../utils/iso-date";
import type PDFDocument from "pdfkit";

import { z } from "zod";

import { prisma } from "../../db/prisma";
import { parseRawRows, rawBigIntToNumber } from "../../db/raw-rows";
import { BITS_TO_USD_RATE, PDF_EXPORT } from "../../config/revenue.config";
import { DAYS_PER_REVENUE_MONTH, estimatePeriodSubscriptionRevenue } from "./revenue.helpers";
import type { BitsStats, RevenueOverview, SubscriptionStats } from "./revenue.types";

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

// 同 streamer 同起始日 in-flight 去重（比照 syncInFlight）。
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
  // to_char 回 string（WHERE 已排除 cheeredDate null）；SUM/COUNT 回 bigint
  const bitsResults = parseRawRows(
    "revenue-csv-bits",
    z.object({ date: z.string(), totalBits: rawBigIntToNumber, eventCount: rawBigIntToNumber }),
    await prisma.$queryRaw`
    SELECT
      to_char("cheeredDate", 'YYYY-MM-DD') as date,
      SUM(bits) as "totalBits",
      COUNT(*) as "eventCount"
    FROM cheer_events
    WHERE "streamerId" = ${streamerId}
      AND "cheeredDate" >= ${startDateOnly.toISOString().slice(0, 10)}::date
    GROUP BY to_char("cheeredDate", 'YYYY-MM-DD')
    ORDER BY date ASC
  `
  );

  for (const row of bitsResults) {
    const dateKey = row.date.slice(0, 10);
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
      const dateStr = toUtcDateKey(sub.snapshotDate);
      const rows = subsByDate.get(dateStr) ?? [];
      rows.push(sub);
      subsByDate.set(dateStr, rows);
    }

    hasMore = subs.length === BATCH_SIZE;
    offset += BATCH_SIZE;
  }

  return { bitsByDate, subsByDate };
}

/**
 * CSV 版面（自 revenue.controller 移入）。訂閱與 bits 的日期
 * 合併後按日期排序（以前只有 bits 的日期被接在檔案最後，沒有排序）；
 * 回傳含 BOM 的完整字串，controller 一次 write，bytes 逐字不變。
 */
export function buildRevenueCsv(data: RevenueCsvExportData): string {
  const { bitsByDate: bitsMap, subsByDate } = data;
  let csv = "\ufeff";
  // SubMonthlyRate 是當日快照的整月費率、不是日收益（原名
  // SubRevenue 逐日加總放大約 30 倍，比照 PDF 改名）；要與
  // 當日 BitsRevenue 同期間加總用末欄 SubDailyEstimate
  // （費率/30，4 位小數避免小頻道逐日進位誤差累積）。
  // 欄位位置 1-8 不變、新欄放最後，位置型解析不受影響；
  // 依欄名讀 SubRevenue 的腳本會直接報錯而非算錯 30 倍。
  csv += "Date,Tier1,Tier2,Tier3,Total,SubMonthlyRate,Bits,BitsRevenue,SubDailyEstimate\n";

  const allDates = Array.from(new Set([...subsByDate.keys(), ...bitsMap.keys()])).sort();
  for (const dateStr of allDates) {
    const bits = bitsMap.get(dateStr);
    const bitsRevenue = bits ? bits.totalBits * BITS_TO_USD_RATE : 0;
    const rows: Array<RevenueCsvSubscriptionRow | undefined> = subsByDate.get(dateStr) ?? [
      undefined,
    ];

    for (const sub of rows) {
      // 無快照日的訂閱人數四欄與金額兩欄都留空、不填 0：
      // 「沒同步」不等於沒有訂閱者或沒收入，填 0 也會拉低
      // AVERAGE(Total)、AVERAGE(SubMonthlyRate)。有快照時人數
      // 0 照寫、金額 NULL 仍輸出 0（與 PDF 平均口徑一致）。
      // 缺快照時 SubDailyEstimate 加總因此低於 PDF 的平均
      // 外推值，對帳公式見 CHANGELOG。
      const counts = sub
        ? `${sub.tier1Count},${sub.tier2Count},${sub.tier3Count},${sub.totalSubscribers}`
        : ",,,";
      const monthlyRate = sub ? (sub.estimatedRevenue || 0).toFixed(2) : "";
      const dailyEstimate = sub
        ? ((sub.estimatedRevenue || 0) / DAYS_PER_REVENUE_MONTH).toFixed(4)
        : "";
      csv +=
        `${dateStr},${counts},${monthlyRate},` +
        `${bits?.totalBits || 0},${bitsRevenue.toFixed(2)},${dailyEstimate}\n`;
    }
  }

  return csv;
}

// 從未同步過訂閱時總覽各欄的 0 是佔位，必須印 N/A；印 0 人與 $0.00
// 會被讀成真的沒有訂閱者
function subscriptionLines({ subscriptions }: RevenueOverview): string[] {
  const { hasSnapshot, current, tier1, tier2, tier3 } = subscriptions;
  const monthlyRevenue = `$${subscriptions.estimatedMonthlyRevenue.toFixed(2)}`;
  return [
    `  Total Subscribers: ${hasSnapshot ? current : "N/A (never synced)"}`,
    `  Tier 1: ${hasSnapshot ? tier1 : "N/A"}`,
    `  Tier 2: ${hasSnapshot ? tier2 : "N/A"}`,
    `  Tier 3: ${hasSnapshot ? tier3 : "N/A"}`,
    `  Monthly Revenue: ${hasSnapshot ? monthlyRevenue : "N/A"}`,
  ];
}

// 表格只列最近幾筆；筆數不足上限時必須寫實際列出的筆數
function historyCaption(total: number): string {
  const shown = Math.min(total, PDF_EXPORT.MAX_RECORDS_PER_TABLE);
  return `(Showing last ${shown} records out of ${total} total)`;
}

/**
 * PDF 版面（自 revenue.controller 移入）。
 * controller 只負責 headers、建 doc、pipe 與錯誤清理。
 */
export function renderRevenuePdf(
  doc: InstanceType<typeof PDFDocument>,
  overview: RevenueOverview,
  subscriptionStats: SubscriptionStats[],
  bitsStats: BitsStats[],
  days: number
): void {
  // 標題
  doc.fontSize(20).font("Helvetica-Bold").text("TWITCH REVENUE REPORT", { align: "center" });
  doc.moveDown(0.5);
  doc.fontSize(12).font("Helvetica").text(`Period: Last ${days} Days`, { align: "center" });
  doc.text(`Generated: ${toUtcDateKey(new Date())}`, { align: "center" });
  doc.moveDown(1);

  // 分隔線
  doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
  doc.moveDown(1);

  // overview.bits 只算本月至今，報表標 Last N Days 須改用 bitsStats 期間合計
  const periodBits = bitsStats.reduce(
    (acc, b) => ({
      totalBits: acc.totalBits + b.totalBits,
      eventCount: acc.eventCount + b.eventCount,
      estimatedRevenue: acc.estimatedRevenue + b.estimatedRevenue,
    }),
    { totalBits: 0, eventCount: 0, estimatedRevenue: 0 }
  );
  // 訂閱同理：overview 是整月費率，須以期間快照折算成 N 天，
  // 否則 7/90 天總額都只算一個月訂閱
  const periodSubscriptionRevenue = estimatePeriodSubscriptionRevenue(subscriptionStats, days);
  const periodTotalRevenue = (periodSubscriptionRevenue ?? 0) + periodBits.estimatedRevenue;
  // 表格列：共用同一 y，避免表頭階梯錯位；列跨頁前先換頁，避免每格各自換頁
  const writeRow = (cells: string[], widths: number[]): void => {
    const rowHeight = 14;
    const pageBottom = (doc.page?.height ?? 842) - 50;
    if (doc.y + rowHeight > pageBottom) doc.addPage();
    const y = doc.y;
    let x = 50;
    cells.forEach((cell, i) => {
      doc.text(cell, x, y);
      x += widths[i] ?? 0;
    });
    doc.x = 50;
    doc.y = y + rowHeight;
  };

  // 總覽摘要
  doc.fontSize(14).font("Helvetica-Bold").text("REVENUE OVERVIEW");
  doc.moveDown(0.5);
  doc.fontSize(11).font("Helvetica");
  doc.text(
    periodSubscriptionRevenue === null
      ? `Total Estimated Revenue: $${periodTotalRevenue.toFixed(2)} (Bits only)`
      : `Total Estimated Revenue: $${periodTotalRevenue.toFixed(2)}`
  );
  doc.moveDown(0.5);

  // 訂閱統計
  doc.fontSize(12).font("Helvetica-Bold").text("Subscriptions:");
  // overview 逾時回的是標記過的舊值，報表上註明。總額已不依賴
  // overview，註記貼在訂閱區才不會誤指總額過期
  if (overview.stale) {
    doc.fontSize(9).font("Helvetica-Oblique");
    doc.text("(Overview data may be outdated: latest query timed out)");
  }
  doc.fontSize(10).font("Helvetica");
  for (const line of subscriptionLines(overview)) doc.text(line);
  // 期間訂閱收益與覆蓋率：快照每日至多一列，列數即涵蓋天數
  doc.text(
    periodSubscriptionRevenue === null
      ? `  Estimated Revenue (Last ${days} Days): N/A (no snapshots in this period)`
      : `  Estimated Revenue (Last ${days} Days): $${periodSubscriptionRevenue.toFixed(2)}` +
          ` (from ${subscriptionStats.length} of ${days} daily snapshots)`
  );
  doc.moveDown(0.5);

  // Bits 統計
  doc.fontSize(12).font("Helvetica-Bold").text("Bits:");
  doc.fontSize(10).font("Helvetica");
  doc.text(`  Total Bits: ${periodBits.totalBits.toLocaleString()}`);
  doc.text(`  Cheer Events: ${periodBits.eventCount}`);
  doc.text(`  Estimated Revenue: $${periodBits.estimatedRevenue.toFixed(2)}`);
  doc.moveDown(1);

  // 訂閱歷史（只顯示最近幾筆以節省記憶體）
  if (subscriptionStats.length > 0) {
    doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
    doc.moveDown(0.5);
    doc.fontSize(14).font("Helvetica-Bold").text("SUBSCRIPTION HISTORY");
    doc
      .fontSize(9)
      .font("Helvetica-Oblique")
      .text(historyCaption(subscriptionStats.length), { align: "left" });
    doc.moveDown(0.5);

    doc.fontSize(9).font("Helvetica-Bold");
    const subWidths = [80, 40, 40, 40, 50, 70];
    // 每列是當日月費率不是日收益，欄名明示免得讀者直接加總
    writeRow(["Date", "T1", "T2", "T3", "Total", "Monthly Rate"], subWidths);
    doc.fontSize(9).font("Helvetica");
    for (const stat of subscriptionStats.slice(-PDF_EXPORT.MAX_RECORDS_PER_TABLE)) {
      writeRow(
        [
          stat.date,
          String(stat.tier1Count),
          String(stat.tier2Count),
          String(stat.tier3Count),
          String(stat.totalSubscribers),
          `$${stat.estimatedRevenue.toFixed(2)}`,
        ],
        subWidths
      );
    }
    doc.moveDown(0.5);
  }

  // Bits 歷史（只顯示最近幾筆以節省記憶體）
  if (bitsStats.length > 0) {
    doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
    doc.moveDown(0.5);
    doc.fontSize(14).font("Helvetica-Bold").text("BITS HISTORY");
    doc
      .fontSize(9)
      .font("Helvetica-Oblique")
      .text(historyCaption(bitsStats.length), { align: "left" });
    doc.moveDown(0.5);

    doc.fontSize(9).font("Helvetica-Bold");
    const bitsWidths = [80, 80, 60, 70];
    writeRow(["Date", "Total Bits", "Events", "Revenue"], bitsWidths);
    doc.fontSize(9).font("Helvetica");
    for (const stat of bitsStats.slice(-PDF_EXPORT.MAX_RECORDS_PER_TABLE)) {
      writeRow(
        [
          stat.date,
          String(stat.totalBits),
          String(stat.eventCount),
          `$${stat.estimatedRevenue.toFixed(2)}`,
        ],
        bitsWidths
      );
    }
    doc.moveDown(0.5);
  }

  // 頁尾說明
  doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
  doc.moveDown(0.5);
  doc.fontSize(9).font("Helvetica-Oblique");
  // 只有訂閱以 50% 分潤折算，Bits 以全額計入總額，兩者必須分開寫；
  // 口徑與網頁收益頁尾（streamer.revenue.revenueDisclaimer）一致
  doc.text(
    "Note: Subscriptions are estimated at the standard 50% split, Bits at the full $0.01 per Bit."
  );
  doc.text("Subscription estimate = average monthly rate from daily snapshots x (days / 30).");
  doc.text("Actual earnings may vary based on your contract with Twitch.");
}
