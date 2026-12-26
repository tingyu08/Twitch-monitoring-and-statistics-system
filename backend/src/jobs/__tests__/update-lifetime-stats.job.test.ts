import cron from "node-cron";
import { prisma } from "../../db/prisma";
import { lifetimeStatsAggregator } from "../../services/lifetime-stats-aggregator.service";
import { refreshViewerChannelSummaryForViewer } from "../../services/viewer-summary-refresh.service";
import { logger } from "../../utils/logger";
import { queueViewerSummaryRefresh } from "../../services/summary-refresh-queue.service";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";
import * as esmImport from "../../utils/esm-import";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    viewerChannelDailyStat: {
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    viewerChannelLifetimeStats: {
      findMany: jest.fn(),
    },
    systemSetting: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../../services/lifetime-stats-aggregator.service", () => ({
  LIFETIME_BATCH_CHUNK_SIZE: 50,
  // 視窗起點用真的實作，job 與 aggregator 共用同一定義
  getActiveDaysWindowStarts: jest.requireActual("../../services/lifetime-stats-aggregator.service")
    .getActiveDaysWindowStarts,
  lifetimeStatsAggregator: {
    aggregateStatsBatch: jest.fn(async (_viewerId: string, channelIds: string[]) => ({
      succeeded: channelIds,
      failed: [],
    })),
    updatePercentileRankings: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../../services/viewer-summary-refresh.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../services/summary-refresh-queue.service", () => ({
  queueViewerSummaryRefresh: jest.fn(),
}));
// update-lifetime side-effect import wiring 註冊 handler；測試 mock 掉
// 避免真 wiring 載入（viewer 已 mock，但註冊會污染佇列 mock 斷言）
jest.mock("../summary-refresh-wiring", () => ({}));

jest.mock("node-cron", () => ({
  __esModule: true,
  default: {
    schedule: jest.fn(() => ({ stop: jest.fn() })),
  },
}));

// TARGET_QUERY_BATCH_SIZE inside the job is 2000
const TARGET_QUERY_BATCH_SIZE = 2000;

// Helper to build fake findMany rows
function makeRows(count: number, prefix = "row") {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    viewerId: `viewer-${prefix}-${i}`,
    channelId: `channel-${prefix}-${i}`,
  }));
}

describe("update-lifetime-stats.job", () => {
  let runLifetimeStatsUpdate: (
    fullUpdate?: boolean
  ) => Promise<{ outcome: string; processed: number; pairFailed: number }>;
  let updateLifetimeStatsJob: () => void;

  beforeAll(() => {
    // Import after mocks are set up (module cache is shared across tests)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../update-lifetime-stats.job");
    runLifetimeStatsUpdate = mod.runLifetimeStatsUpdate;
    updateLifetimeStatsJob = mod.updateLifetimeStatsJob;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    jest.useFakeTimers();

    // Default: both findMany return empty arrays (no targets)
    (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock).mockResolvedValue([]);
    ((prisma.viewerChannelDailyStat as any).groupBy as jest.Mock).mockResolvedValue([]);
    ((prisma.viewerChannelMessageDailyAgg as any).groupBy as jest.Mock).mockResolvedValue([]);
    (prisma["viewerChannelLifetimeStats"].findMany as jest.Mock).mockResolvedValue([]);
    (prisma["$queryRaw"] as jest.Mock).mockResolvedValue([]);
    // 預設檢查點在 24 小時前（正常日，不觸發 backfill 查詢）。
    // 不可預設缺失：缺失會回看 4 天發 backfill 查詢，弄壞斷言 findMany 次數的測試。
    (prisma["systemSetting"].findUnique as jest.Mock).mockResolvedValue({
      value: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    });
    (prisma["systemSetting"].upsert as jest.Mock).mockResolvedValue({});

    // Re-setup aggregateStatsBatch/updatePercentileRankings/refreshViewerChannelSummaryForViewer
    // as clearAllMocks resets call history but not implementations from jest.mock factory
    (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
      async (_viewerId: string, channelIds: string[]) => ({
        succeeded: channelIds,
        failed: [],
      })
    );
    (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockResolvedValue(undefined);
    (refreshViewerChannelSummaryForViewer as jest.Mock).mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Run the job and drain all fake timers so setTimeouts don't stall tests */
  async function run(
    fullUpdate = false
  ): Promise<{ outcome: string; processed: number; pairFailed: number }> {
    const p = runLifetimeStatsUpdate(fullUpdate);
    await jest.runAllTimersAsync();
    return p;
  }

  // -------------------------------------------------------------------------
  // updateLifetimeStatsJob (cron scheduling)
  // -------------------------------------------------------------------------
  describe("updateLifetimeStatsJob", () => {
    it("schedules at 02:30 Asia/Taipei (ADP rescore-2 #13)", () => {
      updateLifetimeStatsJob();

      expect(cron.schedule).toHaveBeenCalledTimes(1);
      expect(cron.schedule).toHaveBeenCalledWith("30 2 * * *", expect.any(Function), {
        timezone: "Asia/Taipei",
      });
    });
  });

  // -------------------------------------------------------------------------
  // runLifetimeStatsUpdate – guard against concurrent execution
  // -------------------------------------------------------------------------
  describe("concurrent execution guard", () => {
    it("skips execution when job is already running and logs a warning", async () => {
      let resolve!: () => void;
      const stall = new Promise<void>((r) => {
        resolve = r;
      });

      // Stall the first call so isRunning stays true while second call is made
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockImplementationOnce(async () => {
        await stall;
        return [];
      });

      // Start first run (blocked at findMany - stall is not a timer, so fake timers won't interfere)
      const first = runLifetimeStatsUpdate(false);

      // Second call should detect isRunning=true and return immediately
      // 回傳 skipped 供離線腳本對映 exit code
      await expect(run(false)).resolves.toMatchObject({ outcome: "skipped" });

      // findMany was only called once (from the first, still-running call)
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledTimes(1);

      // Unblock first run and wait for cleanup
      resolve();
      await jest.runAllTimersAsync();
      await first;
    });
  });

  // -------------------------------------------------------------------------
  // runLifetimeStatsUpdate – incremental update (fullUpdate = false)
  // -------------------------------------------------------------------------
  describe("incremental update (fullUpdate=false)", () => {
    it("does not call aggregateStatsBatch when no targets are found", async () => {
      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).not.toHaveBeenCalled();
      expect(lifetimeStatsAggregator.updatePercentileRankings).not.toHaveBeenCalled();
      expect(refreshViewerChannelSummaryForViewer).not.toHaveBeenCalled();
    });

    it("calls aggregateStatsBatch for each unique target pair found", async () => {
      // Provide 3 unique pairs via dailyStat; messageAgg returns empty
      const rows = makeRows(3, "inc");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(3);
    });

    it("passes preventDecreases=true for incremental update", async () => {
      const rows = makeRows(1, "inc");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        { preventDecreases: true }
      );
    });

    it("calls updatePercentileRankings and refreshViewerChannelSummaryForViewer after processing", async () => {
      const rows = makeRows(1, "inc");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith(
        rows[0]!.channelId
      );
      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith(rows[0]!.viewerId);
    });

    it("deduplicates duplicate viewer-channel pairs from both sources", async () => {
      const sharedRows = [{ id: "1", viewerId: "v1", channelId: "ch1" }];

      // Both sources return the same pair
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(sharedRows);
      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock).mockResolvedValueOnce(sharedRows);

      await run(false);

      // Set deduplication → only 1 aggregateStatsBatch call
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(1);
    });

    it("continues when one aggregateStatsBatch throws (allSettled, review-r4-AA)", async () => {
      const rows = makeRows(3, "inc");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockRejectedValueOnce(
        new Error("DB error")
      );

      await run(false);

      // 三組都嘗試了，失敗只記 warn，不中止整個 job
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(3);
      const { logger } = jest.requireMock("../../utils/logger");
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("1/3 組配對更新失敗")
      );
      expect(logger.error).not.toHaveBeenCalledWith(
        "CronJob",
        ["Lifetime Stats 更新失敗:"],
        expect.any(Error)
      );
      // 配對 2 成功 1 失敗整輪 partial
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-lifetime-stats")?.lastSucceeded).toBe(2);
      expect(jobEntry("update-lifetime-stats")?.lastFailed).toBe(1);
    });

    it("also processes stale pairs whose streak/activeDays decay over time (review-r4-AA)", async () => {
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValueOnce([
        { viewerId: "v-stale", channelId: "ch-stale" },
      ]);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        "v-stale",
        ["ch-stale"],
        {
          preventDecreases: true,
        }
      );
      // review-r5-AJ: activeDays stale 檢查改為 mismatch 查詢，不再用
      // 加寬邊界窗口 groupBy（同一配對會連續多天重算且可能 starvation）。
      expect(prisma["$queryRaw"]).toHaveBeenCalledTimes(1);
      expect((prisma.viewerChannelDailyStat as any).groupBy).not.toHaveBeenCalled();
      expect((prisma.viewerChannelMessageDailyAgg as any).groupBy).not.toHaveBeenCalled();
    });

    // streak 將斷改看最後活動日（daily_stats ∪ message_daily_aggs），
    // 不看 lastWatchedAt（CJ 後只計觀看日，純聊天 streak 會被誤判）
    it("detects breaking streaks by last activity date, not lastWatchedAt", async () => {
      await run(false);

      expect(prisma["viewerChannelLifetimeStats"].findMany).not.toHaveBeenCalled();
      const sql = (prisma["$queryRaw"] as jest.Mock).mock.calls[0][0] as {
        sql: string;
        values: unknown[];
      };
      expect(sql.sql).toContain("MAX(d) AS last_d");
      expect(sql.sql).toMatch(
        /"currentStreakDays" > 0\s+AND \(c\.last_d IS NULL OR c\.last_d::date </
      );
      expect(sql.sql).not.toContain("lastWatchedAt");
      const now = new Date();
      const yesterdayUtc =
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 24 * 60 * 60 * 1000;
      const dates = sql.values.filter((v): v is Date => v instanceof Date).map((d) => d.getTime());
      expect(dates).toContain(yesterdayUtc);
    });

    // 視窗含今天剛好 30/90 天（今天 UTC 午夜 -29/-89 天），不是 31/91
    it("uses 30/90-day windows (-29d/-89d) in the activeDays mismatch query", async () => {
      await run(false);

      const sql = (prisma["$queryRaw"] as jest.Mock).mock.calls[0][0] as {
        values: unknown[];
      };
      const dates = sql.values.filter((v): v is Date => v instanceof Date);
      const now = new Date();
      const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const dayMs = 24 * 60 * 60 * 1000;
      expect(dates.map((d) => d.getTime())).toEqual(
        expect.arrayContaining([todayUtc - 29 * dayMs, todayUtc - 89 * dayMs])
      );
      expect(dates.map((d) => d.getTime())).not.toContain(todayUtc - 30 * dayMs);
      expect(dates.map((d) => d.getTime())).not.toContain(todayUtc - 90 * dayMs);
    });

    // stale 查詢加 LIMIT 封頂載入量，命中上限要 warn
    it("caps the stale query with LIMIT 20000 after ORDER BY", async () => {
      await run(false);

      const sql = (prisma["$queryRaw"] as jest.Mock).mock.calls[0][0] as {
        sql: string;
        values: unknown[];
      };
      expect(sql.sql).toMatch(/ORDER BY ls\."updatedAt" ASC[\s\S]*LIMIT \?\s*$/);
      expect(sql.values).toContain(20000);
    });

    it("warns when stale pairs hit the limit", async () => {
      (prisma["$queryRaw"] as jest.Mock).mockImplementationOnce(async () => {
        // 推過 stale 的 60% 時間預算（12 分鐘），讓處理第一批就停，
        // 避免真的跑 400 批；warn 在收集階段就應發出
        jest.setSystemTime(Date.now() + 13 * 60 * 1000);
        return Array.from({ length: 20000 }, (_, i) => ({
          viewerId: `v-stale-${i}`,
          channelId: `ch-stale-${i}`,
        }));
      });

      await run(false);

      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("stale 配對達上限 20000")
      );
      expect(lifetimeStatsAggregator.aggregateStatsBatch).not.toHaveBeenCalled();
    });

    it("processes activeDays mismatch pairs from the raw query (review-r5-AJ)", async () => {
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValueOnce([
        { viewerId: "v-mismatch", channelId: "ch-mismatch" },
      ]);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        "v-mismatch",
        ["ch-mismatch"],
        { preventDecreases: true }
      );
    });
  });

  // -------------------------------------------------------------------------
  // runLifetimeStatsUpdate – full update (fullUpdate = true)
  // -------------------------------------------------------------------------
  describe("full update (fullUpdate=true)", () => {
    it("queries viewerChannelDailyStat without an updatedAt time filter", async () => {
      await run(true);

      // The first findMany call on dailyStat should not have a where clause with updatedAt
      const calls = (prisma.viewerChannelDailyStat.findMany as jest.Mock).mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0][0].where).toEqual({});
    });

    it("queries viewerChannelMessageDailyAgg without an updatedAt time filter", async () => {
      await run(true);

      const calls = (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock).mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0][0].where).toEqual({});
    });

    it("passes preventDecreases=false for full update", async () => {
      const rows = makeRows(1, "full");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce(rows)
        .mockResolvedValue([]);

      await run(true);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        { preventDecreases: false }
      );
    });

    it("collects from both sources and processes combined unique targets", async () => {
      const dailyRows = makeRows(2, "daily");
      const aggRows = makeRows(2, "agg");

      // fullUpdate runs them sequentially (not Promise.all), so ordering is deterministic
      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce(dailyRows)
        .mockResolvedValue([]);
      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock)
        .mockResolvedValueOnce(aggRows)
        .mockResolvedValue([]);

      await run(true);

      // 4 unique pairs (different prefixes → different viewerIds)
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(4);
    });

    // 超過 TARGET_FLUSH_SIZE（5000）後，collector 仍寫同一個 Set，
    // flush 之後收集到的配對不可被丟掉
    it("processes every pair when targets exceed the flush size", async () => {
      const dailyPages = [
        makeRows(TARGET_QUERY_BATCH_SIZE, "d1"),
        makeRows(TARGET_QUERY_BATCH_SIZE, "d2"),
        makeRows(TARGET_QUERY_BATCH_SIZE, "d3"),
        makeRows(500, "d4"),
      ];
      const aggRows = makeRows(1500, "a1");
      const dailyMock = prisma.viewerChannelDailyStat.findMany as jest.Mock;
      for (const page of dailyPages) dailyMock.mockResolvedValueOnce(page);
      dailyMock.mockResolvedValue([]);
      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock)
        .mockResolvedValueOnce(aggRows)
        .mockResolvedValue([]);

      await run(true);

      const expected = new Set(
        [...dailyPages.flat(), ...aggRows].map((r) => `${r.viewerId}|${r.channelId}`)
      );
      const calls = (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mock.calls;
      const seen = new Set(calls.map(([v, c]: [string, string]) => `${v}|${c}`));
      expect(expected.size).toBe(8000);
      expect(calls).toHaveLength(expected.size);
      expect(seen).toEqual(expected);
    });

    it("logs error with fullUpdate=true when an error occurs", async () => {
      const boom = new Error("full update crash");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockRejectedValueOnce(boom);

      await run(true);

      const { logger } = jest.requireMock("../../utils/logger");
      expect(logger.error).toHaveBeenCalledWith("CronJob", "Lifetime Stats 更新失敗:", boom);
    });
  });

  // -------------------------------------------------------------------------
  // Pagination: cursor-based multi-page fetching
  // -------------------------------------------------------------------------
  describe("pagination", () => {
    it("stops fetching viewerChannelDailyStat after a short (< BATCH_SIZE) page", async () => {
      // Short page (< 2000) signals end of data
      const shortPage = makeRows(500, "short");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(shortPage);

      await run(false);

      // stale activeDays 檢查用 $queryRaw，不用 findMany（review-r5-AJ）
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledTimes(1);
    });

    it("fetches additional pages when a full page (= BATCH_SIZE) is returned", async () => {
      // Full page triggers another fetch; second call returns short page → stop
      const fullPage = makeRows(TARGET_QUERY_BATCH_SIZE, "full");
      const shortPage = makeRows(10, "short");

      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce(shortPage);

      await run(false);

      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledTimes(2);
    });

    it("uses cursor-based pagination: second page includes cursor and skip=1", async () => {
      const page1 = makeRows(TARGET_QUERY_BATCH_SIZE, "pg1");

      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce(page1)
        .mockResolvedValue([]); // second call returns empty → stop

      await run(false);

      const calls = (prisma.viewerChannelDailyStat.findMany as jest.Mock).mock.calls;
      // Second call should include cursor pointing to last row of page1
      expect(calls[1][0].where.id).toEqual({ gt: page1[page1.length - 1]!.id });
    });

    it("fetches multiple pages from viewerChannelMessageDailyAgg until short page", async () => {
      const page1 = makeRows(TARGET_QUERY_BATCH_SIZE, "ma1");
      const page2 = makeRows(100, "ma2"); // short page → stop

      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock)
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2);

      await run(false);

      expect(prisma.viewerChannelMessageDailyAgg.findMany).toHaveBeenCalledTimes(2);
    });

    it("fetches 3 pages when first two are full and third is empty", async () => {
      const page1 = makeRows(TARGET_QUERY_BATCH_SIZE, "p1");
      const page2 = makeRows(TARGET_QUERY_BATCH_SIZE, "p2");

      // fullUpdate=true: sequential collection, so daily stat is fully consumed first
      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2)
        .mockResolvedValueOnce([]); // third call: empty → stop

      await run(true);

      // 3 calls: page1 (full), page2 (full), page3 (empty)
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledTimes(3);
    });
  });

  // -------------------------------------------------------------------------
  // Error handling
  // -------------------------------------------------------------------------
  describe("error handling", () => {
    it("logs the thrown error", async () => {
      const boom = new Error("unexpected failure");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockRejectedValueOnce(boom);

      await run(false);

      const { logger } = jest.requireMock("../../utils/logger");
      expect(logger.error).toHaveBeenCalledWith("CronJob", "Lifetime Stats 更新失敗:", boom);
    });

    it("resets isRunning to false after an error so the next run can proceed", async () => {
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockRejectedValueOnce(
        new Error("crash")
      );

      await run(false);

      // Reset mocks so next run gets clean defaults
      jest.clearAllMocks();
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock).mockResolvedValue([]);
      ((prisma.viewerChannelDailyStat as any).groupBy as jest.Mock).mockResolvedValue([]);
      ((prisma.viewerChannelMessageDailyAgg as any).groupBy as jest.Mock).mockResolvedValue([]);
      (prisma["viewerChannelLifetimeStats"].findMany as jest.Mock).mockResolvedValue([]);
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValue([]);

      // Should not skip (isRunning was reset in finally)
      await run(false);

      // findMany must have been called again (not skipped)
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Batch processing: per-viewer and per-channel post-processing
  // -------------------------------------------------------------------------
  describe("batch processing", () => {
    it("processes all 120 targets across 3 batches of 50", async () => {
      const rows = makeRows(120, "batch");
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(120);
    });

    it("calls updatePercentileRankings once per unique channelId", async () => {
      const rows = [
        { id: "1", viewerId: "v1", channelId: "ch1" },
        { id: "2", viewerId: "v2", channelId: "ch1" },
        { id: "3", viewerId: "v3", channelId: "ch2" },
        { id: "4", viewerId: "v4", channelId: "ch2" },
        { id: "5", viewerId: "v5", channelId: "ch3" },
      ];
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledTimes(3);
      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch1");
      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch2");
      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch3");
    });

    it("calls refreshViewerChannelSummaryForViewer once per unique viewerId", async () => {
      const rows = [
        { id: "1", viewerId: "vA", channelId: "ch1" },
        { id: "2", viewerId: "vA", channelId: "ch2" }, // same viewer, different channel
        { id: "3", viewerId: "vB", channelId: "ch1" },
      ];
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);

      await run(false);

      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledTimes(2);
      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("vA");
      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("vB");
    });
  });

  // 排名/摘要刷新改 allSettled，失敗摘要交給 pending 佇列重試
  describe("ranking and summary refresh failures (review-r6-CK)", () => {
    const rows = [
      { id: "1", viewerId: "vA", channelId: "ch1" },
      { id: "2", viewerId: "vB", channelId: "ch2" },
    ];

    it("continues to summary refresh when one channel ranking fails", async () => {
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockImplementation(
        async (channelId: string) => {
          if (channelId === "ch1") throw new Error("ranking boom");
        }
      );

      await run(false);

      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch2");
      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("vA");
      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("vB");
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("Ranking 本批 1/2")
      );
      expect(logger.error).not.toHaveBeenCalled();
      // 只有排名失敗也 partial（incomplete，不混配對單位）
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-lifetime-stats")?.lastFailed).toBe(0);
    });

    it("stale 收集拋錯與檢查點寫入失敗都記 partial（WV ERR-2）", async () => {
      (prisma["$queryRaw"] as jest.Mock).mockRejectedValueOnce(new Error("stale down"));

      await run(false);

      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");

      resetJobStatusForTests();
      (prisma["systemSetting"].upsert as jest.Mock).mockRejectedValueOnce(
        new Error("checkpoint write down")
      );

      await run(false);

      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
    });

    it("queues only failed viewers for summary retry and keeps going", async () => {
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValueOnce(rows);
      (refreshViewerChannelSummaryForViewer as jest.Mock).mockImplementation(
        async (viewerId: string) => {
          if (viewerId === "vA") throw new Error("summary boom");
        }
      );

      await run(false);

      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("vB");
      expect(queueViewerSummaryRefresh).toHaveBeenCalledTimes(1);
      expect(queueViewerSummaryRefresh).toHaveBeenCalledWith("vA");
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("摘要刷新本批 1/2")
      );
      expect(logger.error).not.toHaveBeenCalled();
      // 只有摘要失敗也降 partial（rankingOrSummaryFailed 單獨成立，
      // 不混配對 failed 單位）
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-lifetime-stats")?.lastFailed).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 完成檢查點
  // -------------------------------------------------------------------------
  describe("completion checkpoint (review-r6-WS)", () => {
    const START = new Date("2026-12-25T02:00:00.000Z");
    const HOUR = 60 * 60 * 1000;
    const findUnique = () => prisma["systemSetting"].findUnique as jest.Mock;
    const upsert = () => prisma["systemSetting"].upsert as jest.Mock;
    const dailyFindMany = () => prisma.viewerChannelDailyStat.findMany as jest.Mock;

    function setCheckpoint(value: string | null) {
      jest.setSystemTime(START);
      findUnique().mockResolvedValue(value === null ? null : { value });
    }

    it("normal checkpoint (24h ago): no backfill query, advances to run start", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);

      await run(false);

      expect(dailyFindMany()).toHaveBeenCalledTimes(1);
      expect(dailyFindMany().mock.calls[0][0].where.updatedAt).toEqual({
        gte: new Date(START.getTime() - 26 * HOUR),
      });
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(upsert()).toHaveBeenCalledWith({
        where: { key: "lifetime_stats_processed_before" },
        create: { key: "lifetime_stats_processed_before", value: START.toISOString() },
        update: { value: START.toISOString() },
      });
    });

    it("missed run (checkpoint 48h ago): backfills [checkpoint-1h, freshFrom)", async () => {
      setCheckpoint(new Date(START.getTime() - 48 * HOUR).toISOString());
      dailyFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockResolvedValueOnce([{ id: "2", viewerId: "v-old", channelId: "ch-old" }]); // backfill

      await run(false);

      expect(dailyFindMany()).toHaveBeenCalledTimes(2);
      expect(dailyFindMany().mock.calls[1][0].where.updatedAt).toEqual({
        gte: new Date(START.getTime() - 49 * HOUR),
        lt: new Date(START.getTime() - 26 * HOUR),
      });
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        "v-old",
        ["ch-old"],
        {
          preventDecreases: true,
        }
      );
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("missing checkpoint: looks back the full 4 days", async () => {
      setCheckpoint(null);

      await run(false);

      expect(dailyFindMany().mock.calls[1][0].where.updatedAt).toEqual({
        gte: new Date(START.getTime() - 4 * 24 * HOUR),
        lt: new Date(START.getTime() - 26 * HOUR),
      });
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["corrupt", "not-a-date"],
      ["future", new Date(START.getTime() + HOUR).toISOString()],
    ])("%s checkpoint: looks back 4 days and is overwritten on success", async (_label, value) => {
      setCheckpoint(value);

      await run(false);

      expect(dailyFindMany().mock.calls[1][0].where.updatedAt.gte).toEqual(
        new Date(START.getTime() - 4 * 24 * HOUR)
      );
      expect(upsert()).toHaveBeenCalledWith(
        expect.objectContaining({ update: { value: START.toISOString() } })
      );
    });

    it("missing checkpoint + failed first run: next run still looks back 4 days", async () => {
      setCheckpoint(null);
      dailyFindMany()
        .mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]) // run1 fresh
        .mockResolvedValueOnce([]) // run1 backfill
        .mockResolvedValueOnce([]) // run2 fresh
        .mockResolvedValueOnce([]); // run2 backfill
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockRejectedValueOnce(
        new Error("DB error")
      );

      await run(false);
      expect(upsert()).not.toHaveBeenCalled();

      jest.setSystemTime(new Date(START.getTime() + 24 * HOUR));
      await run(false);

      // 第二輪 backfill 起點仍是滿 4 天回看，沒有把第一輪失敗區間蓋掉
      expect(dailyFindMany().mock.calls[3][0].where.updatedAt.gte).toEqual(
        new Date(START.getTime() + 24 * HOUR - 4 * 24 * HOUR)
      );
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("checkpoint older than 4 days: lookback capped, gap warned, still advances", async () => {
      setCheckpoint(new Date(START.getTime() - 10 * 24 * HOUR).toISOString());

      await run(false);

      expect(dailyFindMany().mock.calls[1][0].where.updatedAt.gte).toEqual(
        new Date(START.getTime() - 4 * 24 * HOUR)
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining(
          `缺口 ${new Date(START.getTime() - 10 * 24 * HOUR - HOUR).toISOString()} ~ ` +
            `${new Date(START.getTime() - 4 * 24 * HOUR).toISOString()}`
        )
      );
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("fresh pair failure blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockRejectedValueOnce(
        new Error("DB error")
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("檢查點不推進（fresh 配對失敗 1 組）")
      );
    });

    it("backfill pair failure blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 48 * HOUR).toISOString());
      dailyFindMany()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: "2", viewerId: "v-old", channelId: "ch-old" }]);
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockRejectedValueOnce(
        new Error("DB error")
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("backfill 配對失敗 1 組")
      );
    });

    it("fresh collection timeout (zero targets) blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockImplementationOnce(async () => {
        jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
        return [];
      });

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("fresh 收集逾時截斷")
      );
    });

    it("fresh processing timeout blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce(makeRows(51, "fresh"));
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
        async (_viewerId: string, channelIds: string[]) => {
          jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
          return { succeeded: channelIds, failed: [] };
        }
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("fresh 處理逾時截斷")
      );
    });

    it("backfill stops at the 40% budget and stale still runs", async () => {
      setCheckpoint(new Date(START.getTime() - 48 * HOUR).toISOString());
      dailyFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockImplementationOnce(async () => {
          // 推過 backfill 的 40% 預算（8 分鐘），未過 stale 的 60%（12 分鐘）
          jest.setSystemTime(new Date(START.getTime() + 9 * 60 * 1000));
          return [{ id: "2", viewerId: "v-old", channelId: "ch-old" }];
        });
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValueOnce([
        { viewerId: "v-stale", channelId: "ch-stale" },
      ]);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).not.toHaveBeenCalledWith(
        "v-old",
        ["ch-old"],
        expect.anything()
      );
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledWith(
        "v-stale",
        ["ch-stale"],
        {
          preventDecreases: true,
        }
      );
      expect(upsert()).not.toHaveBeenCalled();
    });

    it("changed-channel ranking failure blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockRejectedValueOnce(
        new Error("ranking boom")
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("changed 頻道排名失敗 1 個")
      );
    });

    it("changed-channel ranking timeout truncation blocks advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce(makeRows(51, "fresh"));
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockImplementation(
        async () => {
          jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
        }
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("changed 頻道排名逾時截斷")
      );
    });

    it("stale-only ranking failure does not block advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValueOnce([
        { viewerId: "v-stale", channelId: "ch-stale" },
      ]);
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockRejectedValueOnce(
        new Error("ranking boom")
      );

      await run(false);

      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("stale collection error does not skip ranking or block advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);
      (prisma["$queryRaw"] as jest.Mock).mockRejectedValueOnce(new Error("stale boom"));

      await run(false);

      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch1");
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("summary refresh failure does not block advancement", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);
      (refreshViewerChannelSummaryForViewer as jest.Mock).mockRejectedValueOnce(
        new Error("summary boom")
      );

      await run(false);

      expect(queueViewerSummaryRefresh).toHaveBeenCalledWith("v1");
      expect(upsert()).toHaveBeenCalledTimes(1);
    });

    it("checkpoint read failure: fresh only, no backfill, no advancement", async () => {
      jest.setSystemTime(START);
      findUnique().mockRejectedValueOnce(new Error("DB down"));
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(1);
      expect(dailyFindMany()).toHaveBeenCalledTimes(1);
      expect(upsert()).not.toHaveBeenCalled();
    });

    it("checkpoint write failure does not fail the job", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      upsert().mockRejectedValueOnce(new Error("DB down"));

      // 不拋錯，但 outcome=incomplete（檢查點寫入失敗）
      await expect(run(false)).resolves.toMatchObject({ outcome: "incomplete" });

      expect(logger.error).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("檢查點寫入失敗"),
        expect.any(Error)
      );
    });

    // XK 拆分護欄：changedChannels 快照必須在 backfill 之後、stale 之前，
    // backfill-only 頻道的排名失敗同樣擋推進（快照提早到 backfill 前會漏）。
    it("backfill-only channel ranking failure blocks advancement (XK guard)", async () => {
      setCheckpoint(new Date(START.getTime() - 48 * HOUR).toISOString());
      dailyFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockResolvedValueOnce([{ id: "2", viewerId: "v-old", channelId: "ch-old" }]); // backfill
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockRejectedValueOnce(
        new Error("ranking boom")
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
    });

    // XK 拆分護欄：stale 配對失敗計入 job-status failed，但不擋檢查點推進。
    it("stale pair failure counts as failed but does not block advancement (XK guard)", async () => {
      setCheckpoint(new Date(START.getTime() - 24 * HOUR).toISOString());
      (prisma["$queryRaw"] as jest.Mock).mockResolvedValueOnce([
        { viewerId: "v-stale", channelId: "ch-stale" },
      ]);
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockRejectedValueOnce(
        new Error("aggregate boom")
      );

      await run(false);

      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(jobEntry("update-lifetime-stats")?.lastFailed).toBe(1);
      // 唯一配對失敗、succeeded=0，outcome 為 failure（非 partial）
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("failure");
    });

    // XK 拆分護欄：fullUpdate 成功與拋錯都不記 job-status。
    it("full update records no job-status on success or error (XK guard)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);

      await run(true);

      expect(jobEntry("update-lifetime-stats")?.lastRunAt).toBeNull();

      dailyFindMany().mockRejectedValueOnce(new Error("DB down"));

      await run(true);

      expect(jobEntry("update-lifetime-stats")?.lastRunAt).toBeNull();
    });

    it("full update does not touch the checkpoint", async () => {
      jest.setSystemTime(START);

      await run(true);

      expect(findUnique()).not.toHaveBeenCalled();
      expect(upsert()).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // XK 拆分殘餘護欄
  // -------------------------------------------------------------------------
  describe("XK split residual guards (review-r6-XU)", () => {
    const START = new Date("2026-12-25T02:00:00.000Z");
    const HOUR = 60 * 60 * 1000;
    const findUnique = () => prisma["systemSetting"].findUnique as jest.Mock;
    const upsert = () => prisma["systemSetting"].upsert as jest.Mock;
    const dailyFindMany = () => prisma.viewerChannelDailyStat.findMany as jest.Mock;
    const aggFindMany = () => prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock;
    const queryRaw = () => prisma["$queryRaw"] as jest.Mock;
    const aggregateCalls = () =>
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mock.calls.map(
        ([v, c]: [string, string]) => `${v}|${c}`
      );

    function setCheckpoint(hoursAgo: number) {
      jest.setSystemTime(START);
      findUnique().mockResolvedValue({
        value: new Date(START.getTime() - hoursAgo * HOUR).toISOString(),
      });
    }

    function expectPartialIncomplete(succeeded: number) {
      expect(jobEntry("update-lifetime-stats")).toMatchObject({
        lastOutcome: "partial",
        lastSucceeded: succeeded,
        lastFailed: 0,
        lastError: { name: "Error", code: "LIFETIME_INCOMPLETE" },
      });
    }

    // fresh/backfill/stale 三邊重疊只處理一次；B 同時在 backfill 與 stale，
    // 鎖住 stale 刪 backfill 的迴圈（B 若只在 backfill，該迴圈刪掉也不紅）。
    // B 由 messageAgg 供應，順便鎖 backfill 的 agg 來源。
    it("processes overlapping fresh/backfill/stale pairs exactly once (XU)", async () => {
      setCheckpoint(48);
      const a = { id: "a", viewerId: "v-a", channelId: "ch-a" };
      const b = { id: "b", viewerId: "v-b", channelId: "ch-b" };
      dailyFindMany()
        .mockResolvedValueOnce([a]) // fresh
        .mockResolvedValueOnce([a]); // backfill（daily 來源重疊 A）
      aggFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockResolvedValueOnce([b]); // backfill（agg 來源 B）
      queryRaw().mockResolvedValueOnce([
        { viewerId: "v-a", channelId: "ch-a" },
        { viewerId: "v-b", channelId: "ch-b" },
        { viewerId: "v-c", channelId: "ch-c" },
      ]);

      await run(false);

      expect(aggregateCalls()).toEqual(["v-a|ch-a", "v-b|ch-b", "v-c|ch-c"]);
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(jobEntry("update-lifetime-stats")).toMatchObject({
        lastOutcome: "success",
        lastSucceeded: 3,
        lastFailed: 0,
        lastError: null,
      });
    });

    // backfill 收集拋錯降級續跑（XU 定案）：stale/排名/摘要照跑、檢查點
    // 不推進、failed 不混 +1。agg 延遲回 P 驗證 allSettled+clear：部分
    // 收集的 P 不可留在 backfillTargets 被 stale 誤排除，須由 stale 處理。
    it("backfill collection failure degrades instead of aborting the run (XU)", async () => {
      setCheckpoint(48);
      const boom = Object.assign(new Error("backfill down"), { code: "P2024" });
      dailyFindMany()
        .mockResolvedValueOnce([{ id: "a", viewerId: "v-a", channelId: "ch-a" }]) // fresh
        .mockRejectedValueOnce(boom); // backfill daily 立刻拋錯
      aggFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve([{ id: "p", viewerId: "v-p", channelId: "ch-p" }]), 10)
            )
        ); // backfill agg 延遲回 P
      queryRaw().mockResolvedValueOnce([
        { viewerId: "v-p", channelId: "ch-p" },
        { viewerId: "v-s", channelId: "ch-s" },
      ]);

      await run(false);

      expect(aggregateCalls()).toEqual(["v-a|ch-a", "v-p|ch-p", "v-s|ch-s"]);
      expect(
        (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mock.calls.map(
          ([c]: [string]) => c
        )
      ).toEqual(["ch-a", "ch-p", "ch-s"]);
      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        "Lifetime Stats backfill 配對收集失敗，跳過本輪 backfill 階段",
        boom
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("檢查點不推進（backfill 收集失敗）")
      );
      expect(logger.error).not.toHaveBeenCalled();
      expect(jobEntry("update-lifetime-stats")).toMatchObject({
        lastOutcome: "partial",
        lastSucceeded: 3,
        lastFailed: 0,
        lastError: { name: "Error", code: "P2024" },
      });
    });

    // importPLimit 在 try 內取得：載入失敗記 failed=1、檢查點未讀未寫，
    // finally 重置 isRunning，下一輪走真 shim 正常跑完。
    it("importPLimit failure records failed=1 and next run recovers (XU)", async () => {
      setCheckpoint(24);
      const boom = new Error("p-limit load boom");
      const spy = jest.spyOn(esmImport, "importPLimit").mockRejectedValueOnce(boom);
      try {
        await run(false);

        expect(findUnique()).not.toHaveBeenCalled();
        expect(dailyFindMany()).not.toHaveBeenCalled();
        expect(aggFindMany()).not.toHaveBeenCalled();
        expect(queryRaw()).not.toHaveBeenCalled();
        expect(upsert()).not.toHaveBeenCalled();
        expect(lifetimeStatsAggregator.aggregateStatsBatch).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith("CronJob", "Lifetime Stats 更新失敗:", boom);
        expect(jobEntry("update-lifetime-stats")).toMatchObject({
          lastOutcome: "failure",
          lastSucceeded: 0,
          lastFailed: 1,
        });

        dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);
        await run(false);

        expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(1);
        expect(upsert()).toHaveBeenCalledTimes(1);
        expect(jobEntry("update-lifetime-stats")).toMatchObject({
          lastOutcome: "success",
          lastSucceeded: 1,
          lastFailed: 0,
          lastError: null,
        });
      } finally {
        spy.mockRestore();
      }
    });

    // stale 三分支只降 partial＋LIFETIME_INCOMPLETE，不擋推進、failed 不混入。
    // 達上限用 20000 列同一配對：Set 去重只處理 1 組、不觸發 timedOut，
    // 才能隔離驗證 limitReached → staleIncomplete（既有達上限測試同時
    // 推進時間，partial 會被 timedOut 掩護）。
    it("stale limit reached: partial only, checkpoint still advances (XU)", async () => {
      setCheckpoint(24);
      queryRaw().mockResolvedValueOnce(
        Array.from({ length: 20000 }, () => ({ viewerId: "v-stale", channelId: "ch-stale" }))
      );

      await run(false);

      expect(aggregateCalls()).toEqual(["v-stale|ch-stale"]);
      expect(upsert()).toHaveBeenCalledTimes(1);
      expectPartialIncomplete(1);
    });

    it("already past 60% budget entering stale: no query, partial only (XU)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockImplementationOnce(async () => {
        // fresh 收集推到 +13 分：過 stale 60%（12 分）、未過總時限（20 分）
        jest.setSystemTime(new Date(START.getTime() + 13 * 60 * 1000));
        return [{ id: "1", viewerId: "v1", channelId: "ch1" }];
      });
      queryRaw().mockResolvedValue([]);

      await run(false);

      expect(queryRaw()).not.toHaveBeenCalled();
      expect(aggregateCalls()).toEqual(["v1|ch1"]);
      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledWith("ch1");
      expect(upsert()).toHaveBeenCalledTimes(1);
      expectPartialIncomplete(1);
    });

    it("stale processing truncated at 60% budget: partial only (XU)", async () => {
      setCheckpoint(24);
      queryRaw().mockResolvedValueOnce(makeRows(51, "stale"));
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
        async (_viewerId: string, channelIds: string[]) => {
          jest.setSystemTime(new Date(START.getTime() + 13 * 60 * 1000));
          return { succeeded: channelIds, failed: [] };
        }
      );

      await run(false);

      // 逐配對檢查時限，第一組就推過預算，其餘跳過（原批次屏障跑滿 50）
      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(1);
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("部分完成（超時中止）")
      );
      expectPartialIncomplete(1);
    });

    // 檢查點推進必須早於結尾 log（advanceCheckpoint 在 recordJobRun/結尾
    // log 之前）；逾時輪 warn 順序 processTargets → 不推進 → 部分完成。
    it("checkpoint upsert precedes the completion log on success (XU)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce([{ id: "1", viewerId: "v1", channelId: "ch1" }]);

      await run(false);

      const info = logger.info as jest.Mock;
      const infoOrder = (substr: string) => {
        const idx = info.mock.calls.findIndex(
          ([, msg]: [string, string]) => typeof msg === "string" && msg.includes(substr)
        );
        expect(idx).toBeGreaterThan(-1);
        return info.mock.invocationCallOrder[idx];
      };
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(upsert().mock.invocationCallOrder[0]).toBeLessThan(infoOrder("檢查點已推進至")!);
      expect(infoOrder("檢查點已推進至")).toBeLessThan(infoOrder("Lifetime Stats 更新完成")!);
    });

    it("timeout warns run processTargets, checkpoint, partial in order (XU)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(makeRows(51, "fresh"));
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
        async (_viewerId: string, channelIds: string[]) => {
          jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
          return { succeeded: channelIds, failed: [] };
        }
      );

      await run(false);

      expect(upsert()).not.toHaveBeenCalled();
      const warn = logger.warn as jest.Mock;
      const warnIndex = (substr: string) => {
        const idx = warn.mock.calls.findIndex(
          ([, msg]: [string, string]) => typeof msg === "string" && msg.includes(substr)
        );
        expect(idx).toBeGreaterThan(-1);
        return idx;
      };
      const processIdx = warnIndex("Lifetime Stats 更新達到執行時間上限，已處理 1/51");
      const checkpointIdx = warnIndex("檢查點不推進");
      const partialIdx = warnIndex("部分完成（超時中止）");
      expect(processIdx).toBeLessThan(checkpointIdx);
      expect(checkpointIdx).toBeLessThan(partialIdx);
      expectPartialIncomplete(1);
    });

    // backfill 收集/處理逾時原因互相掩護（既有 40% 測試兩者同時觸發）：
    // 各自隔離，漏任一個檢查點都會越過缺口。
    it("backfill collection timeout alone blocks advancement (XU)", async () => {
      setCheckpoint(48);
      dailyFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockImplementationOnce(async () => {
          jest.setSystemTime(new Date(START.getTime() + 9 * 60 * 1000));
          return [];
        }); // backfill 收集推過 40%（8 分）且回空

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).not.toHaveBeenCalled();
      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("檢查點不推進（backfill 收集逾時截斷）")
      );
      const warnText = (logger.warn as jest.Mock).mock.calls.map(([, m]) => m).join("\n");
      expect(warnText).not.toContain("backfill 處理逾時截斷");
    });

    it("backfill processing timeout alone blocks advancement (XU)", async () => {
      setCheckpoint(48);
      dailyFindMany()
        .mockResolvedValueOnce([]) // fresh
        .mockResolvedValueOnce(makeRows(51, "backfill"));
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
        async (_viewerId: string, channelIds: string[]) => {
          jest.setSystemTime(new Date(START.getTime() + 9 * 60 * 1000));
          return { succeeded: channelIds, failed: [] };
        }
      );

      await run(false);

      expect(lifetimeStatsAggregator.aggregateStatsBatch).toHaveBeenCalledTimes(1);
      expect(upsert()).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "CronJob",
        expect.stringContaining("檢查點不推進（backfill 處理逾時截斷）")
      );
      const warnText = (logger.warn as jest.Mock).mock.calls.map(([, m]) => m).join("\n");
      expect(warnText).not.toContain("backfill 收集逾時截斷");
    });
  });

  // -------------------------------------------------------------------------
  // 摘要刷新逾時剩餘觀眾排入重試佇列
  // -------------------------------------------------------------------------
  describe("summary refresh timeout remainder queueing (review-r6-YB)", () => {
    const START = new Date("2026-12-25T02:00:00.000Z");
    const HOUR = 60 * 60 * 1000;
    const findUnique = () => prisma["systemSetting"].findUnique as jest.Mock;
    const upsert = () => prisma["systemSetting"].upsert as jest.Mock;
    const dailyFindMany = () => prisma.viewerChannelDailyStat.findMany as jest.Mock;
    const queryRaw = () => prisma["$queryRaw"] as jest.Mock;
    const refreshMock = () => refreshViewerChannelSummaryForViewer as jest.Mock;
    const queueMock = () => queueViewerSummaryRefresh as jest.Mock;
    const queuedIds = () => queueMock().mock.calls.map(([v]: [string]) => v);
    const refreshedIds = () => refreshMock().mock.calls.map(([v]: [string]) => v);
    const warnText = () => (logger.warn as jest.Mock).mock.calls.map(([, m]) => m).join("\n");

    function setCheckpoint(hoursAgo: number) {
      jest.setSystemTime(START);
      findUnique().mockResolvedValue({
        value: new Date(START.getTime() - hoursAgo * HOUR).toISOString(),
      });
    }

    // 同一頻道多位觀眾：排名只有 1 個頻道，逾時點精確落在摘要階段。
    function viewerRows(count: number, channelId = "ch1") {
      return Array.from({ length: count }, (_, i) => ({
        id: `r${i}`,
        viewerId: `v${i}`,
        channelId,
      }));
    }

    function expireDuringRefresh() {
      refreshMock().mockImplementation(async () => {
        jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
      });
    }

    // 剩餘 70 位（> 一批 50）才能分辨 slice(i) 與 slice(i, i+50)／
    // 只排 viewerArray[i]／漏 break 等錯誤實作（Claude 辯論指出）。
    it("queues all 70 remaining viewers on summary timeout and still advances (YB)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(viewerRows(120));
      expireDuringRefresh();

      await run(false);

      const refreshed = refreshedIds();
      const queued = queuedIds();
      expect(refreshed).toHaveLength(50);
      expect(queued).toHaveLength(70);
      // 每筆只傳 viewerId 一個參數（forEach(queueFn) 多傳 index/array 會紅）
      expect(queueMock().mock.calls.every((call: unknown[]) => call.length === 1)).toBe(true);
      expect(new Set([...refreshed, ...queued])).toEqual(
        new Set(viewerRows(120).map((r) => r.viewerId))
      );
      expect(refreshed.filter((v) => queued.includes(v))).toEqual([]);
      // 不擋推進：檢查點照常推進至本輪開始時刻
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(upsert()).toHaveBeenCalledWith(
        expect.objectContaining({ update: { value: START.toISOString() } })
      );
      expect(warnText()).toContain(
        "摘要刷新達到執行時間上限，已處理 50/120，其餘 70 位已排入重試佇列"
      );
      // timedOut 降 partial（「部分完成」log 區分 timedOut 與
      // rankingOrSummaryFailed 兩種 partial 來源）
      expect(warnText()).toContain("部分完成（超時中止）");
      expect(jobEntry("update-lifetime-stats")).toMatchObject({
        lastOutcome: "partial",
        lastSucceeded: 120,
        lastFailed: 0,
        lastError: { name: "Error", code: "LIFETIME_INCOMPLETE" },
      });
    });

    // 殘餘：stale-only 排名逾時截斷不擋推進。用 50 fresh + 1 stale
    // （各自不同頻道）才能殺掉漏 slice(i) 的 some() 變異（純 stale 時
    // 整個 channelArray 都不是 changed，漏 slice 也假綠）。排名逾時
    // 同時使摘要 i=0 全排，含 stale-only 觀眾。
    it("stale-only ranking timeout truncation does not block; all summaries queued (YB)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(makeRows(50, "fresh"));
      queryRaw().mockResolvedValueOnce([{ viewerId: "v-stale", channelId: "ch-stale" }]);
      (lifetimeStatsAggregator.updatePercentileRankings as jest.Mock).mockImplementation(
        async () => {
          jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
        }
      );

      await run(false);

      expect(lifetimeStatsAggregator.updatePercentileRankings).toHaveBeenCalledTimes(50);
      expect(warnText()).toContain("Ranking 更新達到執行時間上限，已處理 50/51");
      expect(warnText()).not.toContain("changed 頻道排名逾時截斷");
      expect(refreshMock()).not.toHaveBeenCalled();
      expect(new Set(queuedIds())).toEqual(
        new Set([...makeRows(50, "fresh").map((r) => r.viewerId), "v-stale"])
      );
      expect(warnText()).toContain(
        "摘要刷新達到執行時間上限，已處理 0/51，其餘 51 位已排入重試佇列"
      );
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
    });

    // 邊界：恰好一批 50 位、最後一批執行中逾時——迴圈自然結束、
    // 不排入、timedOut 未設，整輪 success（正常完成不排）。
    it("exactly one batch expiring mid-refresh queues nothing and succeeds (YB)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(viewerRows(50));
      expireDuringRefresh();

      await run(false);

      expect(refreshMock()).toHaveBeenCalledTimes(50);
      expect(queueMock()).not.toHaveBeenCalled();
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(jobEntry("update-lifetime-stats")).toMatchObject({
        lastOutcome: "success",
        lastSucceeded: 50,
        lastFailed: 0,
        lastError: null,
      });
    });

    // 檢查點已因配對失敗被擋時仍排入（stale-only 觀眾不靠擋推進
    // 再選中）；不推進原因完整字串同時殺 B/C（摘要逾時也擋）變異。
    it("still queues remainder when checkpoint already blocked by pair failure (YB)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(viewerRows(120));
      (lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock).mockImplementation(
        async (viewerId: string, channelIds: string[]) => {
          if (viewerId === "v0") throw new Error("aggregate boom");
          return { succeeded: channelIds, failed: [] };
        }
      );
      expireDuringRefresh();

      await run(false);

      // v0 配對失敗不在 affectedViewers：119 位中刷新 50、排入 69
      expect(refreshedIds()).toHaveLength(50);
      expect(queuedIds()).toHaveLength(69);
      expect(queuedIds()).not.toContain("v0");
      expect(upsert()).not.toHaveBeenCalled();
      // 原因清單完整等於配對失敗一項（摘要逾時不追加擋推進原因）
      expect(warnText()).toContain("檢查點不推進（fresh 配對失敗 1 組），現有檢查點");
    });

    // 同批失敗 + 逾時：失敗者與剩餘者各排一次、不重複。
    it("failed viewer in expiring batch and remainder each queued once (YB)", async () => {
      setCheckpoint(24);
      dailyFindMany().mockResolvedValueOnce(viewerRows(120));
      refreshMock().mockImplementation(async (viewerId: string) => {
        jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
        if (viewerId === "v0") throw new Error("summary boom");
      });

      await run(false);

      const queued = queuedIds();
      expect(queued).toHaveLength(71);
      expect(new Set(queued).size).toBe(71);
      expect(queued).toContain("v0");
      expect(warnText()).toContain("摘要刷新本批 1/50 位觀眾失敗，已排入重試佇列");
      expect(upsert()).toHaveBeenCalledTimes(1);
      expect(jobEntry("update-lifetime-stats")?.lastOutcome).toBe("partial");
    });

    // YG 改寫 YB：fullUpdate（離線腳本）不受時限，摘要跑到完、
    // 不排沒有消費者的佇列；不碰檢查點、不記 job-status。
    it("full update ignores runtime limit and refreshes all summaries (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(120));
      expireDuringRefresh();

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "completed", processed: 120, pairFailed: 0 });
      expect(refreshedIds()).toHaveLength(120);
      expect(queueMock()).not.toHaveBeenCalled();
      expect(warnText()).not.toContain("達到執行時間上限");
      expect(findUnique()).not.toHaveBeenCalled();
      expect(upsert()).not.toHaveBeenCalled();
      expect(jobEntry("update-lifetime-stats")?.lastRunAt).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // 全量不受時限 + outcome 回傳
  // -------------------------------------------------------------------------
  describe("full update unlimited runtime and outcome (review-r6-YG)", () => {
    const START = new Date("2026-12-25T02:00:00.000Z");
    const dailyFindMany = () => prisma.viewerChannelDailyStat.findMany as jest.Mock;
    const messageFindMany = () => prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock;
    const aggregateMock = () => lifetimeStatsAggregator.aggregateStatsBatch as jest.Mock;
    const rankingMock = () => lifetimeStatsAggregator.updatePercentileRankings as jest.Mock;
    const refreshMock = () => refreshViewerChannelSummaryForViewer as jest.Mock;
    const queueMock = () => queueViewerSummaryRefresh as jest.Mock;
    const warnText = () => (logger.warn as jest.Mock).mock.calls.map(([, m]) => m).join("\n");

    function viewerRows(count: number, channelId = "ch1") {
      return Array.from({ length: count }, (_, i) => ({
        id: `r${i}`,
        viewerId: `v${i}`,
        channelId,
      }));
    }

    // 主測試：第一次收集就跳過時限、滿頁 2000 列 + 第二頁 1 列 +
    // 訊息聚合 1 列、頻道 >50。配對/排名/摘要全數處理才算完成；
    // 只放寬排名/摘要（A 案）或任一階段仍受限都會在這裡紅。
    it("processes all pairs, rankings and summaries past the limit (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany()
        .mockImplementationOnce(async () => {
          jest.setSystemTime(new Date(START.getTime() + 21 * 60 * 1000));
          return makeRows(2000, "daily");
        })
        .mockResolvedValueOnce(makeRows(1, "daily2"));
      messageFindMany().mockResolvedValueOnce(makeRows(1, "msg"));

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "completed", processed: 2002, pairFailed: 0 });
      expect(aggregateMock()).toHaveBeenCalledTimes(2002);
      expect(rankingMock()).toHaveBeenCalledTimes(2002);
      expect(refreshMock()).toHaveBeenCalledTimes(2002);
      expect(queueMock()).not.toHaveBeenCalled();
      expect(warnText()).not.toContain("達到執行時間上限");
      expect(warnText()).not.toContain("部分完成");
    });

    it("pair failure only is incomplete (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(10));
      aggregateMock().mockImplementation(async (viewerId: string, channelIds: string[]) => {
        if (viewerId === "v0") throw new Error("aggregate boom");
        return { succeeded: channelIds, failed: [] };
      });

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "incomplete", processed: 10, pairFailed: 1 });
      expect(queueMock()).not.toHaveBeenCalled();
    });

    it("ranking failure only is incomplete (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(10));
      rankingMock().mockRejectedValue(new Error("ranking boom"));

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "incomplete", pairFailed: 0 });
      expect(refreshMock()).toHaveBeenCalledTimes(10);
      expect(queueMock()).not.toHaveBeenCalled();
    });

    // 全量摘要失敗不排佇列（離線腳本佇列無消費者），以 incomplete
    // 讓腳本 exit 1 並 log 請重跑；增量仍排佇列（既有測試覆蓋）。
    it("summary failure is incomplete and does not queue (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(10));
      refreshMock().mockImplementation(async (viewerId: string) => {
        if (viewerId === "v0") throw new Error("summary boom");
      });

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "incomplete", pairFailed: 0 });
      expect(queueMock()).not.toHaveBeenCalled();
      expect(warnText()).toContain("請重跑完整重算補齊");
    });

    it("collection error is failed, not swallowed as completed (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockRejectedValueOnce(new Error("db down"));

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "failed", processed: 0 });
    });

    // 全量暫時性 DB 錯誤（P2028）的整塊重試在 aggregator 內
    // （aggregateStatsBatch 單元測試覆蓋）；job 層 batch 拋錯
    // 只計失敗一次、不重試。
    it("counts batch failure once without job-level retry (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(10));
      let v0Attempts = 0;
      aggregateMock().mockImplementation(async (viewerId: string, channelIds: string[]) => {
        if (viewerId === "v0") {
          v0Attempts += 1;
          throw Object.assign(new Error("tx timeout"), { code: "P2028" });
        }
        return { succeeded: channelIds, failed: [] };
      });

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "incomplete", pairFailed: 1 });
      expect(v0Attempts).toBe(1);
    });

    it("retries transient summary errors in full update (YG)", async () => {
      jest.setSystemTime(START);
      dailyFindMany().mockResolvedValueOnce(viewerRows(10));
      let v0Attempts = 0;
      refreshMock().mockImplementation(async (viewerId: string) => {
        if (viewerId === "v0" && ++v0Attempts === 1) {
          throw Object.assign(new Error("tx timeout"), { code: "P2028" });
        }
      });

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "completed" });
      expect(v0Attempts).toBe(2);
      expect(queueMock()).not.toHaveBeenCalled();
    });

    // 排名 UPDATE 已在 aggregator 內包 retry，
    // job 層不另包——巢狀最壞 16 次嘗試/頻道。暫時性排名失敗只
    // 呼叫一次、以 incomplete 回報（全量 exit 1 重跑、增量擋檢查點）。
    it.each([true, false])(
      "does not nest-retry ranking failures at job layer, full=%s (YN)",
      async (full) => {
        jest.setSystemTime(START);
        dailyFindMany().mockResolvedValueOnce(viewerRows(10));
        rankingMock().mockRejectedValue(
          Object.assign(new Error("deadlock detected"), { code: "40P01" })
        );

        const result = await run(full);

        expect(result).toMatchObject({ outcome: "incomplete", pairFailed: 0 });
        expect(rankingMock()).toHaveBeenCalledTimes(1);
      }
    );

    // processedPairs 跨 flush/跨來源去重（此前無覆蓋：flush 測試
    // 全不重複、去重測試跑增量）。daily 三頁各 2000 觸發 flush
    // （滿 5000 清空 targets），第 4 頁混入第 1、2 頁已 flush 的
    // 配對，message 頁混入第 2 頁配對＋1 組新配對；重複組必須取自
    // 已 flush 區間，否則 targets 自己就去重、測不到 processedPairs。
    it("deduplicates pairs across flushes and sources in full update (YN)", async () => {
      jest.setSystemTime(START);
      const page = (from: number, count: number) =>
        Array.from({ length: count }, (_, i) => ({
          id: `r${from + i}`,
          viewerId: `v${from + i}`,
          channelId: "ch1",
        }));
      dailyFindMany()
        .mockResolvedValueOnce(page(0, 2000))
        .mockResolvedValueOnce(page(2000, 2000))
        .mockResolvedValueOnce(page(4000, 2000))
        .mockResolvedValueOnce([
          { id: "dup1", viewerId: "v0", channelId: "ch1" },
          { id: "dup2", viewerId: "v2500", channelId: "ch1" },
        ]);
      messageFindMany().mockResolvedValueOnce([
        { id: "dup3", viewerId: "v2500", channelId: "ch1" },
        { id: "new1", viewerId: "v9999", channelId: "ch1" },
      ]);

      const result = await run(true);

      expect(result).toMatchObject({ outcome: "completed", processed: 6001, pairFailed: 0 });
      expect(aggregateMock()).toHaveBeenCalledTimes(6001);
      const aggregatedViewers = aggregateMock().mock.calls.map(([viewerId]) => viewerId);
      expect(new Set(aggregatedViewers).size).toBe(6001);
    });
  });
});
