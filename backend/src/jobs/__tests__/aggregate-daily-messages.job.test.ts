import { renderRawSql } from "../../../test-helpers/owner-scope";
import { aggregateDailyMessages, rebuildDailyMessageAggs } from "../aggregate-daily-messages.job";
import { prisma } from "../../db/prisma";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    systemSetting: { findUnique: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));
jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
  },
}));

const NEW_WATERMARK_KEY = "message_agg_last_closed_day";
const LEGACY_WATERMARK_KEY = "message_agg_last_aggregated_at";

/** 固定測試時間：2026-12-11 02:30 UTC。已關閉的最新一日是 12/10，重算窗口為 12/09 起。 */
const NOW = new Date("2026-12-11T02:30:00.000Z");

type MockTx = {
  $executeRaw: jest.Mock;
  $queryRaw: jest.Mock;
  systemSetting: { upsert: jest.Mock };
};

function createMockTx(): MockTx {
  return {
    $executeRaw: jest.fn().mockResolvedValue(0),
    // 依 SQL 區分 advisory lock 與 FOR SHARE 鎖查詢回傳形狀
    $queryRaw: jest.fn(async (sqlArgs: unknown[]) => {
      const strings = sqlArgs[0] as unknown as { join: (sep: string) => string };
      if (strings.join(" ").includes("AS mismatch")) {
        return [{ mismatch: true }];
      }
      if (strings.join(" ").includes("FOR SHARE")) {
        return [
          { id: "v1", isAnonymized: false },
          { id: "v2", isAnonymized: true },
        ];
      }
      return [{ locked: true }];
    }),
    systemSetting: { upsert: jest.fn().mockResolvedValue({}) },
  };
}

/**
 * 從 Prisma.sql identity mock 的呼叫參數中取出所有日期值。
 * replaceDay 改傳 UTC 字串參數（YYYY-MM-DD HH:MM:SS）::timestamp，
 * 不再傳 Date，兩種都要解析。
 */
function collectDates(calls: unknown[][]): Date[] {
  const dates: Date[] = [];
  for (const call of calls) {
    const sqlArgs = call[0] as unknown[];
    for (const arg of sqlArgs) {
      if (arg instanceof Date) {
        dates.push(arg);
      } else if (typeof arg === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(arg)) {
        dates.push(new Date(arg.replace(" ", "T") + "Z"));
      }
    }
  }
  return dates;
}

/** 從 Prisma.sql identity mock 的呼叫參數中取出 SQL 文字 */
function collectSqlTexts(calls: unknown[][]): string[] {
  return calls.map((call) => {
    const sqlArgs = call[0] as unknown[];
    const strings = sqlArgs[0] as unknown as { join: (sep: string) => string };
    return strings.join(" ");
  });
}

describe("aggregateDailyMessages (replace 模式)", () => {
  let mockTx: MockTx;
  let watermarkValue: string | null;
  let legacyWatermarkValue: string | null;

  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    mockTx = createMockTx();
    watermarkValue = null;
    legacyWatermarkValue = null;
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (prisma.systemSetting.findUnique as jest.Mock).mockImplementation(
      async (args: { where: { key: string } }) => {
        if (args.where.key === NEW_WATERMARK_KEY) {
          return watermarkValue === null ? null : { value: watermarkValue };
        }
        if (args.where.key === LEGACY_WATERMARK_KEY) {
          return legacyWatermarkValue === null ? null : { value: legacyWatermarkValue };
        }
        return null;
      }
    );
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: MockTx) => Promise<unknown>) => cb(mockTx)
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("skips aggregation when circuit breaker is active", async () => {
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    await aggregateDailyMessages();

    expect(prisma.systemSetting.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("replaces only closed UTC days and advances the watermark per day", async () => {
    // 水印停在 12/09 00:00（已處理到 12/08 結束），應處理 12/09 與 12/10
    watermarkValue = "2026-12-09T00:00:00.000Z";

    await aggregateDailyMessages();

    const executeRawCalls = mockTx.$executeRaw.mock.calls;
    const sqlTexts = collectSqlTexts(executeRawCalls);
    // 每天一次 DELETE + 一次 INSERT
    expect(sqlTexts.filter((sql) => sql.includes("DELETE FROM")).length).toBe(2);
    expect(sqlTexts.filter((sql) => sql.includes("INSERT INTO")).length).toBe(2);
    // 不再用 DATE() 從 timestamp 推算日期，也不做 increment 累加
    expect(sqlTexts.join(" ")).not.toContain("DATE(");
    // Z：日期參數用 ::timestamp，不依賴 session TimeZone
    expect(sqlTexts.join(" ")).toContain("::timestamp");
    expect(sqlTexts.join(" ")).not.toContain("::timestamptz");
    expect(sqlTexts.join(" ")).not.toContain('viewer_channel_message_daily_aggs."totalMessages" +');

    const dates = collectDates(executeRawCalls).map((date) => date.toISOString().slice(0, 10));
    expect(dates).toContain("2026-12-09");
    expect(dates).toContain("2026-12-10");
    // 以 DELETE 呼叫的日期為準：只處理 12/09 與 12/10，開放中的 12/11 絕不碰
    // （INSERT 的 WHERE 視窗 dayEnd 會帶到次日午夜，不能用全部 Date 值判斷）
    const deleteDates = executeRawCalls
      .filter((call) => collectSqlTexts([call])[0]!.includes("DELETE FROM"))
      .map((call) => collectDates([call])[0]?.toISOString().slice(0, 10));
    expect(deleteDates).toEqual(["2026-12-09", "2026-12-10"]);

    // 水印逐日推進，最後停在 12/10 結束（12/11 00:00）
    const upsertCalls = mockTx.systemSetting.upsert.mock.calls;
    expect(upsertCalls.length).toBe(2);
    expect(upsertCalls[0][0].update.value).toBe("2026-12-10T00:00:00.000Z");
    expect(upsertCalls[1][0].update.value).toBe("2026-12-11T00:00:00.000Z");
  });

  // 先 FOR SHARE 鎖 viewers 再 DELETE agg，鎖序與清除/刪帳一致
  it("locks viewers FOR SHARE before deleting agg rows (OQ)", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";

    await aggregateDailyMessages();

    const queryTexts = collectSqlTexts(mockTx.$queryRaw.mock.calls);
    const shareIdx = queryTexts.findIndex((sql) => sql.includes("FOR SHARE"));
    expect(shareIdx).toBeGreaterThanOrEqual(0);
    expect(queryTexts[shareIdx]).toContain("UNION");
    const firstDeleteOrder = Math.min(
      ...mockTx.$executeRaw.mock.calls.map((call, i) =>
        collectSqlTexts([call])[0]!.includes("DELETE FROM")
          ? (mockTx.$executeRaw.mock.invocationCallOrder[i] ?? Number.POSITIVE_INFINITY)
          : Number.POSITIVE_INFINITY
      )
    );
    expect(mockTx.$queryRaw.mock.invocationCallOrder[shareIdx]).toBeLessThan(firstDeleteOrder);
  });

  // 匿名化 viewer 必須被 JS filter 擋在 INSERT 外
  it("excludes anonymized viewers from the INSERT (OT)", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";

    await aggregateDailyMessages();

    const insertCalls = mockTx.$executeRaw.mock.calls.filter((call) =>
      collectSqlTexts([call])[0]!.includes("INSERT INTO")
    );
    expect(insertCalls.length).toBeGreaterThan(0);
    for (const call of insertCalls) {
      const args = call[0] as unknown[];
      expect(args).toContainEqual(["v1"]);
      expect(args).not.toContainEqual(["v1", "v2"]);
    }
  });

  it("skips INSERT when all locked viewers are anonymized (OT)", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";
    mockTx.$queryRaw.mockImplementation(async (sqlArgs: unknown[]) => {
      const strings = sqlArgs[0] as unknown as { join: (sep: string) => string };
      if (strings.join(" ").includes("AS mismatch")) {
        return [{ mismatch: true }];
      }
      if (strings.join(" ").includes("FOR SHARE")) {
        return [{ id: "v2", isAnonymized: true }];
      }
      return [{ locked: true }];
    });

    await aggregateDailyMessages();

    const sqlTexts = collectSqlTexts(mockTx.$executeRaw.mock.calls);
    expect(sqlTexts.filter((sql) => sql.includes("DELETE FROM")).length).toBe(2);
    expect(sqlTexts.filter((sql) => sql.includes("INSERT INTO")).length).toBe(0);
    expect(mockTx.systemSetting.upsert).toHaveBeenCalledTimes(2);
  });

  it("advances the watermark on an empty day", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";
    mockTx.$executeRaw.mockResolvedValue(0);

    await aggregateDailyMessages();

    // 當天完全沒有訊息仍要推進水印、清掉殘留列
    expect(mockTx.$executeRaw).toHaveBeenCalled();
    expect(mockTx.systemSetting.upsert).toHaveBeenCalledTimes(2);
  });

  it("rechecks the most recent closed days on every run", async () => {
    // 水印已超前（處理到 12/10 結束），仍應重算 12/09 與 12/10
    watermarkValue = "2026-12-11T00:00:00.000Z";

    await aggregateDailyMessages();

    // 以 DELETE 呼叫的日期為準：重算 12/09 與 12/10，開放中的 12/11 絕不碰
    const deleteDates = mockTx.$executeRaw.mock.calls
      .filter((call) => collectSqlTexts([call])[0]!.includes("DELETE FROM"))
      .map((call) => collectDates([call])[0]?.toISOString().slice(0, 10));
    expect(deleteDates).toEqual(["2026-12-09", "2026-12-10"]);
  });

  it("migrates the legacy watermark by flooring it to the UTC day", async () => {
    // 舊水印落在 12/05 當天中間，往下取到 12/05 00:00，應從 12/05 開始處理
    legacyWatermarkValue = "2026-12-05T15:30:00.000Z";

    await aggregateDailyMessages();

    const deleteDates = mockTx.$executeRaw.mock.calls
      .filter((call) => collectSqlTexts([call])[0]!.includes("DELETE FROM"))
      .map((call) => collectDates([call])[0]?.toISOString().slice(0, 10));
    expect(deleteDates).toEqual([
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
    ]);
  });

  it("skips remaining days when the day lock is unavailable", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";
    mockTx.$queryRaw.mockResolvedValue([{ locked: false }]);

    await aggregateDailyMessages();

    expect(mockTx.$executeRaw).not.toHaveBeenCalled();
    expect(mockTx.systemSetting.upsert).not.toHaveBeenCalled();
    // 拿不到鎖 incomplete，整輪 partial 不可假成功
    expect(jobEntry("aggregate-daily-messages")?.lastOutcome).toBe("partial");
    expect(jobEntry("aggregate-daily-messages")?.lastSucceeded).toBe(0);
  });

  // diff 一致就整日跳過，不 DELETE/INSERT、不鎖 viewer，
  // updatedAt 不被每小時重檢刷新
  it("skips writes entirely when the daily diff shows no mismatch (VY)", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";
    mockTx.$queryRaw.mockImplementation(async (sqlArgs: unknown[]) => {
      const strings = sqlArgs[0] as unknown as { join: (sep: string) => string };
      const text = strings.join(" ");
      if (text.includes("EXISTS")) {
        return [{ mismatch: false }];
      }
      return [{ locked: true }];
    });

    await aggregateDailyMessages();

    expect(mockTx.$executeRaw).not.toHaveBeenCalled();
    const queryTexts = collectSqlTexts(mockTx.$queryRaw.mock.calls);
    expect(queryTexts.some((sql) => sql.includes("FOR SHARE"))).toBe(false);
    // 水印仍逐日推進（12/09、12/10 兩天）
    expect(mockTx.systemSetting.upsert).toHaveBeenCalledTimes(2);
  });

  // 水印已達最新已關閉日結束時，recheck 不重寫水印（空更新防護）
  it("does not rewrite an up-to-date watermark on recheck days (VY)", async () => {
    watermarkValue = "2026-12-11T00:00:00.000Z";

    await aggregateDailyMessages();

    expect(mockTx.systemSetting.upsert).not.toHaveBeenCalled();
  });

  // 水印指向未來必須寫回自癒，不能被空更新防護卡住
  it("rewrites a future watermark instead of getting stuck (VY)", async () => {
    watermarkValue = "2027-06-01T00:00:00.000Z";

    await aggregateDailyMessages();

    const upsertCalls = mockTx.systemSetting.upsert.mock.calls;
    expect(upsertCalls.length).toBeGreaterThan(0);
    expect(upsertCalls[upsertCalls.length - 1][0].update.value).toBe("2026-12-11T00:00:00.000Z");
  });

  // diff 回傳異常（非 false）走修正路徑，寧可多寫不可漏修
  it("falls back to rewriting when the diff result is abnormal (VY)", async () => {
    watermarkValue = "2026-12-09T00:00:00.000Z";
    mockTx.$queryRaw.mockImplementation(async (sqlArgs: unknown[]) => {
      const strings = sqlArgs[0] as unknown as { join: (sep: string) => string };
      const text = strings.join(" ");
      if (text.includes("FOR SHARE")) {
        return [{ id: "v1", isAnonymized: false }];
      }
      if (text.includes("EXISTS")) {
        return [];
      }
      return [{ locked: true }];
    });

    await aggregateDailyMessages();

    const sqlTexts = collectSqlTexts(mockTx.$executeRaw.mock.calls);
    expect(sqlTexts.some((sql) => sql.includes("INSERT INTO"))).toBe(true);
    // INSERT 帶 IS DISTINCT FROM guard，相同列不空更新
    expect(sqlTexts.join(" ")).toContain("IS DISTINCT FROM EXCLUDED");
  });
});

describe("rebuildDailyMessageAggs", () => {
  let mockTx: MockTx;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    mockTx = createMockTx();
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: MockTx) => Promise<unknown>) => cb(mockTx)
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("rejects a range starting before the retention cutoff", async () => {
    // 2026-12-11 往回 90 天是 09/12 02:30，第一個完整日是 09/13
    await expect(
      rebuildDailyMessageAggs(
        new Date("2026-09-12T00:00:00.000Z"),
        new Date("2026-12-10T00:00:00.000Z")
      )
    ).rejects.toThrow("保留");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an unclosed end day", async () => {
    await expect(
      rebuildDailyMessageAggs(
        new Date("2026-12-09T00:00:00.000Z"),
        new Date("2026-12-11T00:00:00.000Z")
      )
    ).rejects.toThrow("尚未關閉");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rebuilds a valid range without touching the watermark", async () => {
    const result = await rebuildDailyMessageAggs(
      new Date("2026-12-09T00:00:00.000Z"),
      new Date("2026-12-10T00:00:00.000Z")
    );

    expect(result.processedDays).toBe(2);
    expect(mockTx.$executeRaw).toHaveBeenCalledTimes(4);
    expect(mockTx.systemSetting.upsert).not.toHaveBeenCalled();
  });

  // 少了日期條件會連其他日期的統計一起刪；過了保留期的日子沒有
  // 原始訊息可重算，刪了救不回來
  it("deletes orphan rows only on the day being rebuilt", async () => {
    const day = new Date("2026-12-10T00:00:00.000Z");

    await rebuildDailyMessageAggs(day, day);

    const sqls = mockTx.$executeRaw.mock.calls.map((call) => renderRawSql(call[0]));
    expect(sqls.find((sql) => sql.startsWith("DELETE FROM"))).toContain(
      `daily_aggs a WHERE a.date = '2026-12-10 00:00:00'::timestamp AND a."viewerId" = ANY(`
    );
  });

  it("fails when the day lock is unavailable", async () => {
    mockTx.$queryRaw.mockResolvedValue([{ locked: false }]);

    await expect(
      rebuildDailyMessageAggs(
        new Date("2026-12-10T00:00:00.000Z"),
        new Date("2026-12-10T00:00:00.000Z")
      )
    ).rejects.toThrow("其他實例");
    expect(mockTx.$executeRaw).not.toHaveBeenCalled();
  });
});
