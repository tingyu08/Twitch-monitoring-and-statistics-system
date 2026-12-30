/**
 * CSV/PDF 版面自 revenue.controller 移入 revenue-export.service，
 * 本檔以完整產物逐字比對（CSV）與 mock doc 呼叫序列（PDF）鎖定版面不變。
 */

jest.mock("../../../db/prisma", () => ({
  prisma: { $queryRaw: jest.fn(), subscriptionSnapshot: { findMany: jest.fn() } },
}));

jest.mock("../../../config/revenue.config", () => ({
  BITS_TO_USD_RATE: 0.01,
  PDF_EXPORT: { MAX_DAYS: 90, MAX_RECORDS_PER_TABLE: 10 },
}));

import { renderRawSql, scopedTable } from "../../../../test-helpers/owner-scope";
import { prisma } from "../../../db/prisma";
import { omitUndefined } from "../../../utils/omit-undefined";
import {
  buildRevenueCsv,
  getRevenueCsvExportData,
  renderRevenuePdf,
} from "../revenue-export.service";
import type { RevenueCsvExportData } from "../revenue-export.service";
import { estimatePeriodSubscriptionRevenue } from "../revenue.helpers";
import type { RevenueOverview } from "../revenue.types";

describe("getRevenueCsvExportData", () => {
  const subscriberTotals = ({ subsByDate }: RevenueCsvExportData) =>
    [...subsByDate.values()].flat().map((row) => row.totalSubscribers);

  beforeEach(() => {
    jest.clearAllMocks();
    const snapshotDate = new Date();
    snapshotDate.setUTCHours(0, 0, 0, 0);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    (prisma.subscriptionSnapshot.findMany as jest.Mock).mockImplementation(
      scopedTable([
        { streamerId: "streamer-1", snapshotDate, totalSubscribers: 3 },
        { streamerId: "streamer-2", snapshotDate, totalSubscribers: 900 },
      ]).findMany
    );
  });

  it("Bits 與訂閱快照都只取該實況主的", async () => {
    const data = await getRevenueCsvExportData("streamer-1", 7);

    expect(subscriberTotals(data)).toEqual([3]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(renderRawSql((prisma.$queryRaw as jest.Mock).mock.calls[0])).toContain(
      `FROM cheer_events WHERE "streamerId" = 'streamer-1' AND "cheeredDate" >=`
    );
  });

  // 併發共用鍵少了 streamerId，後到者會併入前者的查詢、拿到別人的收益
  it("兩位實況主同時匯出同一區間，各自拿到自己的收益", async () => {
    const [first, second] = await Promise.all([
      getRevenueCsvExportData("streamer-1", 7),
      getRevenueCsvExportData("streamer-2", 7),
    ]);

    expect(subscriberTotals(first)).toEqual([3]);
    expect(subscriberTotals(second)).toEqual([900]);
  });
});

describe("buildRevenueCsv（AEP #55）", () => {
  it("BOM+表頭+日期合併排序逐字輸出，同日多列訂閱逐列寫", () => {
    const csv = buildRevenueCsv({
      bitsByDate: new Map([
        ["2025-01-03", { totalBits: 100, eventCount: 1 }],
        ["2025-01-01", { totalBits: 250, eventCount: 2 }],
      ]),
      subsByDate: new Map([
        [
          "2025-01-01",
          [
            {
              tier1Count: 3,
              tier2Count: 1,
              tier3Count: 0,
              totalSubscribers: 4,
              estimatedRevenue: 20,
            },
            {
              tier1Count: 5,
              tier2Count: 0,
              tier3Count: 1,
              totalSubscribers: 6,
              estimatedRevenue: null,
            },
          ],
        ],
        [
          "2025-01-02",
          [
            {
              tier1Count: 1,
              tier2Count: 0,
              tier3Count: 0,
              totalSubscribers: 1,
              estimatedRevenue: 0,
            },
          ],
        ],
      ]),
    });
    // SubMonthlyRate 是整月費率（原 SubRevenue 逐日加總放大約
    // 30 倍）；SubDailyEstimate=費率/30 可與 BitsRevenue 加總。
    // 無快照日（01-03）訂閱人數四欄與金額兩欄都留空不填 0；
    // 有快照金額 NULL（01-01 第二列）仍輸出 0。
    expect(csv).toBe(
      "\ufeffDate,Tier1,Tier2,Tier3,Total,SubMonthlyRate,Bits,BitsRevenue,SubDailyEstimate\n" +
        "2025-01-01,3,1,0,4,20.00,250,2.50,0.6667\n" +
        "2025-01-01,5,0,1,6,0.00,250,2.50,0.0000\n" +
        "2025-01-02,1,0,0,1,0.00,0,0.00,0.0000\n" +
        "2025-01-03,,,,,,100,1.00,\n"
    );
  });

  // 空白只代表「那天沒有快照」：真的有快照且訂閱者為 0 時人數
  // 必須照寫 0，兩種情況在檔案裡要分得出來；欄數不因留空改變
  it("有快照的 0 人寫 0、沒快照留空，兩者可區分且欄數不變", () => {
    const csv = buildRevenueCsv({
      bitsByDate: new Map([["2025-01-02", { totalBits: 100, eventCount: 1 }]]),
      subsByDate: new Map([
        [
          "2025-01-01",
          [
            {
              tier1Count: 0,
              tier2Count: 0,
              tier3Count: 0,
              totalSubscribers: 0,
              estimatedRevenue: 0,
            },
          ],
        ],
      ]),
    });
    const [header, zeroSubsDay, noSnapshotDay] = csv
      .trimEnd()
      .split("\n")
      .map((line) => line.split(","));
    expect(header).toHaveLength(9);
    expect(zeroSubsDay?.slice(1, 5)).toEqual(["0", "0", "0", "0"]);
    expect(zeroSubsDay).toHaveLength(9);
    expect(noSnapshotDay?.slice(1, 5)).toEqual(["", "", "", ""]);
    expect(noSnapshotDay).toHaveLength(9);
  });

  it("空資料只有 BOM+表頭", () => {
    expect(buildRevenueCsv({ bitsByDate: new Map(), subsByDate: new Map() })).toBe(
      "\ufeffDate,Tier1,Tier2,Tier3,Total,SubMonthlyRate,Bits,BitsRevenue,SubDailyEstimate\n"
    );
  });
});

describe("buildRevenueCsv SubDailyEstimate 加總（AIS）", () => {
  it("30 天單一 Tier1 費率 2.495 加總誤差小於 1 分（4 位小數）", () => {
    const subsByDate = new Map(
      Array.from({ length: 30 }, (_, i) => [
        `2025-01-${String(i + 1).padStart(2, "0")}`,
        [
          {
            tier1Count: 1,
            tier2Count: 0,
            tier3Count: 0,
            totalSubscribers: 1,
            estimatedRevenue: 2.495,
          },
        ],
      ])
    );
    const csv = buildRevenueCsv({ bitsByDate: new Map(), subsByDate });
    const dailySum = csv
      .trimEnd()
      .split("\n")
      .slice(1)
      .reduce((sum, line) => {
        // 不用 .at(-1)（tsconfig.test 的 lib 不含 ES2022）
        const cols = line.split(",");
        return sum + Number(cols[cols.length - 1]);
      }, 0);
    expect(Math.abs(dailySum - 2.495)).toBeLessThan(0.01);
  });
});

describe("renderRevenuePdf（AEP #55）", () => {
  const overview: RevenueOverview = {
    subscriptions: {
      hasSnapshot: true,
      current: 10,
      estimatedMonthlyRevenue: 50,
      tier1: 8,
      tier2: 2,
      tier3: 0,
    },
    bits: { totalBits: 999, estimatedRevenue: 9.99, eventCount: 9 },
    totalEstimatedRevenue: 59.99,
    monthToDate: {
      startDate: "2026-03-01",
      endDate: "2026-03-15",
      days: 15,
      snapshotDays: 2,
      subscriptionRevenue: 25,
      totalRevenue: 34.99,
    },
    stale: true,
  };

  function makeDoc(y: number) {
    const calls: unknown[][] = [];
    const doc: Record<string, unknown> = { y, x: 50, page: { height: 842 } };
    for (const name of ["fontSize", "font", "moveDown", "moveTo", "lineTo", "stroke", "addPage"]) {
      doc[name] = jest.fn((...args: unknown[]) => {
        calls.push([name, ...args]);
        return doc;
      });
    }
    doc.text = jest.fn((...args: unknown[]) => {
      calls.push(["text", ...args]);
      return doc;
    });
    return { doc, calls };
  }

  it("版面呼叫序列逐字鎖定（凍結日期、stale 註記、期間 bits 合計）", () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-02-03T04:05:06.000Z"));
    try {
      const { doc, calls } = makeDoc(100);
      renderRevenuePdf(
        doc as never,
        overview,
        [
          {
            date: "2026-02-01",
            tier1Count: 3,
            tier2Count: 1,
            tier3Count: 0,
            totalSubscribers: 4,
            estimatedRevenue: 20,
          },
        ],
        [{ date: "2026-02-01", totalBits: 250, estimatedRevenue: 2.5, eventCount: 2 }],
        30
      );
      const texts = calls.filter((c) => c[0] === "text").map((c) => c[1]);
      expect(texts).toEqual([
        "TWITCH REVENUE REPORT",
        "Period: Last 30 Days",
        "Generated: 2026-02-03",
        "REVENUE OVERVIEW",
        // 快照月費率 20 折算 30 天 = 20 + 期間 bits 2.50；
        // 不用 overview 整月 50，bits 非本月值
        "Total Estimated Revenue: $22.50",
        "Subscriptions:",
        // stale 註記貼訂閱區：總額已不依賴 overview
        "(Overview data may be outdated: latest query timed out)",
        "  Total Subscribers: 10",
        "  Tier 1: 8",
        "  Tier 2: 2",
        "  Tier 3: 0",
        "  Monthly Revenue: $50.00",
        "  Estimated Revenue (Last 30 Days): $20.00 (from 1 of 30 daily snapshots)",
        "Bits:",
        "  Total Bits: 250",
        "  Cheer Events: 2",
        "  Estimated Revenue: $2.50",
        "SUBSCRIPTION HISTORY",
        "(Showing last 1 records out of 1 total)",
        "Date",
        "T1",
        "T2",
        "T3",
        "Total",
        "Monthly Rate",
        "2026-02-01",
        "3",
        "1",
        "0",
        "4",
        "$20.00",
        "BITS HISTORY",
        "(Showing last 1 records out of 1 total)",
        "Date",
        "Total Bits",
        "Events",
        "Revenue",
        "2026-02-01",
        "250",
        "2",
        "$2.50",
        // Bits 以全額計入上方總額，頁尾不可寫成全部以 50% 分潤
        "Note: Subscriptions are estimated at the standard 50% split, Bits at the full $0.01 per Bit.",
        "Subscription estimate = average monthly rate from daily snapshots x (days / 30).",
        "Actual earnings may vary based on your contract with Twitch.",
      ]);
      // 表格列座標：表頭列 y 由 doc.y 起、x 依寬度累進
      const dateCell = calls.find((c) => c[0] === "text" && c[1] === "Date");
      expect(dateCell).toEqual(["text", "Date", 50, 100]);
      expect(doc.addPage).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // 總額混用期間。夾具刻意讓 overview 月費率 50、
  // 快照平均 60、最後一列 100、加總/30=4 全不相同，分辨公式來源
  function renderTexts(
    subscriptionStats: Array<{ estimatedRevenue: number }>,
    bitsRevenue: number,
    days: number
  ): string[] {
    const { doc, calls } = makeDoc(100);
    renderRevenuePdf(
      doc as never,
      omitUndefined<RevenueOverview>({ ...overview, stale: undefined }),
      subscriptionStats.map((stat, i) => ({
        date: `2026-02-0${i + 1}`,
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: stat.estimatedRevenue,
      })),
      bitsRevenue > 0
        ? [
            {
              date: "2026-02-01",
              totalBits: bitsRevenue * 100,
              estimatedRevenue: bitsRevenue,
              eventCount: 1,
            },
          ]
        : [],
      days
    );
    return calls.filter((c) => c[0] === "text").map((c) => c[1] as string);
  }

  it.each([
    [7, "14.00", "16.50"],
    [30, "60.00", "62.50"],
    [90, "180.00", "182.50"],
  ])("訂閱月費率平均 60 折算 %i 天（bits 2.50）", (days, subRevenue, total) => {
    const texts = renderTexts([{ estimatedRevenue: 20 }, { estimatedRevenue: 100 }], 2.5, days);
    expect(texts).toContain(`Total Estimated Revenue: $${total}`);
    expect(texts).toContain(
      `  Estimated Revenue (Last ${days} Days): $${subRevenue} (from 2 of ${days} daily snapshots)`
    );
  });

  it("不變式：PDF days=D 總額等於總覽 monthToDate 同天數折算加 Bits", () => {
    const snapshots = [{ estimatedRevenue: 20 }, { estimatedRevenue: 100 }];
    const monthToDateTotal = (estimatePeriodSubscriptionRevenue(snapshots, 15) ?? 0) + 2.5;
    expect(renderTexts(snapshots, 2.5, 15)).toContain(
      `Total Estimated Revenue: $${monthToDateTotal.toFixed(2)}`
    );
  });

  it("期間無快照印 N/A、總額只含 Bits，不拿 overview 過期費率外推", () => {
    const texts = renderTexts([], 2.5, 90);
    expect(texts).toContain("Total Estimated Revenue: $2.50 (Bits only)");
    expect(texts).toContain(
      "  Estimated Revenue (Last 90 Days): N/A (no snapshots in this period)"
    );
  });

  // 從未同步與「同步過、真的 0 人」必須分得出來
  it.each([
    [
      "從未同步印 N/A",
      false,
      ["Total Subscribers: N/A (never synced)", "Tier 1: N/A", "Tier 2: N/A", "Tier 3: N/A"],
      "Monthly Revenue: N/A",
    ],
    [
      "同步過的 0 人照印 0",
      true,
      ["Total Subscribers: 0", "Tier 1: 0", "Tier 2: 0", "Tier 3: 0"],
      "Monthly Revenue: $0.00",
    ],
  ])("訂閱區：%s", (_label, hasSnapshot, counts, monthlyRevenue) => {
    const { doc, calls } = makeDoc(100);
    renderRevenuePdf(
      doc as never,
      {
        ...overview,
        subscriptions: {
          hasSnapshot,
          current: 0,
          estimatedMonthlyRevenue: 0,
          tier1: 0,
          tier2: 0,
          tier3: 0,
        },
      },
      [],
      [],
      30
    );
    const texts = calls.filter((c) => c[0] === "text").map((c) => c[1]);
    const start = texts.indexOf(`  ${counts[0]}`);
    expect(start).toBeGreaterThan(-1);
    expect(texts.slice(start, start + 5)).toEqual(
      [...counts, monthlyRevenue].map((line) => `  ${line}`)
    );
  });

  // 表格最多列 10 筆：說明的筆數必須等於表格實際列數
  it.each([
    [7, 7],
    [10, 10],
    [30, 10],
  ])("歷史共 %i 筆時說明與表格都是 %i 筆", (total, shown) => {
    const dates = Array.from({ length: total }, (_, i) => `d${i + 1}`);
    const { doc, calls } = makeDoc(100);
    renderRevenuePdf(
      doc as never,
      overview,
      dates.map((date) => ({
        date: `sub-${date}`,
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 5,
      })),
      dates.map((date) => ({
        date: `bits-${date}`,
        totalBits: 100,
        estimatedRevenue: 1,
        eventCount: 1,
      })),
      30
    );
    const texts = calls.filter((c) => c[0] === "text").map((c) => String(c[1]));
    const caption = `(Showing last ${shown} records out of ${total} total)`;
    expect(texts.filter((text) => text === caption)).toHaveLength(2);
    expect(texts.filter((text) => text.startsWith("sub-"))).toHaveLength(shown);
    expect(texts.filter((text) => text.startsWith("bits-"))).toHaveLength(shown);
  });

  it("單列月費率 50 選 7 天折算除不盡進位到分", () => {
    const texts = renderTexts([{ estimatedRevenue: 50 }], 2.5, 7);
    expect(texts).toContain("Total Estimated Revenue: $14.17");
    expect(texts).toContain(
      "  Estimated Revenue (Last 7 Days): $11.67 (from 1 of 7 daily snapshots)"
    );
  });

  it("分項先進位到分：Tier1 2.495 加 bits 30 總額 32.50 而非 32.49", () => {
    const texts = renderTexts([{ estimatedRevenue: 2.495 }], 30, 30);
    expect(texts).toContain("Total Estimated Revenue: $32.50");
    expect(texts).toContain(
      "  Estimated Revenue (Last 30 Days): $2.50 (from 1 of 30 daily snapshots)"
    );
  });

  it("列跨頁底時先 addPage（writeRow 換頁守衛）", () => {
    const { doc } = makeDoc(790); // pageBottom = 842-50=792，790+14 > 792
    renderRevenuePdf(
      doc as never,
      omitUndefined<RevenueOverview>({ ...overview, stale: undefined }),
      [
        {
          date: "2026-02-01",
          tier1Count: 1,
          tier2Count: 0,
          tier3Count: 0,
          totalSubscribers: 1,
          estimatedRevenue: 5,
        },
      ],
      [],
      7
    );
    expect(doc.addPage).toHaveBeenCalled();
  });
});
