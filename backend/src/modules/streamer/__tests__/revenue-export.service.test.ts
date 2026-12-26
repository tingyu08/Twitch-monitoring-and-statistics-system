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

import { omitUndefined } from "../../../utils/omit-undefined";
import { buildRevenueCsv, renderRevenuePdf } from "../revenue-export.service";
import type { RevenueOverview } from "../revenue.types";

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
    expect(csv).toBe(
      "\ufeffDate,Tier1,Tier2,Tier3,Total,SubRevenue,Bits,BitsRevenue\n" +
        "2025-01-01,3,1,0,4,20.00,250,2.50\n" +
        "2025-01-01,5,0,1,6,0.00,250,2.50\n" +
        "2025-01-02,1,0,0,1,0.00,0,0.00\n" +
        "2025-01-03,0,0,0,0,0.00,100,1.00\n"
    );
  });

  it("空資料只有 BOM+表頭", () => {
    expect(buildRevenueCsv({ bitsByDate: new Map(), subsByDate: new Map() })).toBe(
      "\ufeffDate,Tier1,Tier2,Tier3,Total,SubRevenue,Bits,BitsRevenue\n"
    );
  });
});

describe("renderRevenuePdf（AEP #55）", () => {
  const overview: RevenueOverview = {
    subscriptions: { current: 10, estimatedMonthlyRevenue: 50, tier1: 8, tier2: 2, tier3: 0 },
    bits: { totalBits: 999, estimatedRevenue: 9.99, eventCount: 9 },
    totalEstimatedRevenue: 59.99,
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
        // 50 + 期間 bits 2.50（非 overview.bits 本月值）
        "Total Estimated Revenue: $52.50",
        "(Overview data may be outdated: latest query timed out)",
        "Subscriptions:",
        "  Total Subscribers: 10",
        "  Tier 1: 8",
        "  Tier 2: 2",
        "  Tier 3: 0",
        "  Monthly Revenue: $50.00",
        "Bits:",
        "  Total Bits: 250",
        "  Cheer Events: 2",
        "  Estimated Revenue: $2.50",
        "SUBSCRIPTION HISTORY",
        "(Showing last 10 records out of 1 total)",
        "Date",
        "T1",
        "T2",
        "T3",
        "Total",
        "Revenue",
        "2026-02-01",
        "3",
        "1",
        "0",
        "4",
        "$20.00",
        "BITS HISTORY",
        "(Showing last 10 records out of 1 total)",
        "Date",
        "Total Bits",
        "Events",
        "Revenue",
        "2026-02-01",
        "250",
        "2",
        "$2.50",
        "Note: Revenue estimates are based on standard 50% revenue share.",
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
