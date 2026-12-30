import {
  getStreamerSummary,
  getStreamerTimeSeries,
  getStreamerHeatmap,
  getStreamerGameStats,
  getChannelGameStats,
  getChannelGameStatsAndViewerTrendsForRange,
  getStreamerVideos,
  getStreamerClips,
  getHeatmapSqlFallbackCountForTests,
  resetHeatmapWarnThrottleForTests,
} from "../streamer.service";
import { prisma } from "../../../db/prisma";
import { cacheManager } from "../../../utils/cache-manager";
import { twurpleVideoService } from "../../../services/twitch-video.service";
import { logger } from "../../../utils/logger";

// Mock @prisma/client so Prisma.sql tagged template literal works without a real DB
jest.mock("@prisma/client", () => {
  const sqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
    __prismaRawQuery: true,
  });
  sqlTag.join = (parts: unknown[], _sep: unknown) => parts;
  return {
    Prisma: {
      sql: sqlTag,
      join: sqlTag.join,
      empty: { __prismaRawQuery: true, strings: [], values: [] },
      raw: (s: string) => s,
    },
    PrismaClient: jest.fn().mockImplementation(() => ({})),
  };
});

jest.mock("../../../db/prisma", () => ({
  prisma: {
    streamer: {
      findUnique: jest.fn(),
    },
    channel: {
      findFirst: jest.fn(),
    },
    streamSession: {
      findMany: jest.fn(),
    },
    video: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    clip: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../../../services/twitch-video.service", () => ({
  twurpleVideoService: {
    syncVideos: jest.fn(),
    syncClips: jest.fn(),
  },
}));

describe("StreamerService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cacheManager.clear(); // Prevent test-to-test cache pollution
  });

  // ============================================================
  // getStreamerSummary
  // ============================================================
  describe("getStreamerSummary", () => {
    it("should return empty zeros when channel not found", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      const res = await getStreamerSummary("s1", "7d");
      // 完整五欄鎖合約（isEstimated 必填）。channel 缺失佔位
      // 是否應回 true 觸發 UI dataSyncing 警告待產品決策，此處鎖
      // 現況 false、非定論。
      expect(res).toStrictEqual({
        range: "7d",
        totalStreamHours: 0,
        totalStreamSessions: 0,
        avgStreamDurationMinutes: 0,
        isEstimated: false,
      });
    });

    // 零值不快取——頻道接回後第二次呼叫須拿到真資料
    it("does not cache zero summary when channel missing (LF)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce(null);
      const first = await getStreamerSummary("s_lf_summary", "7d");
      expect(first.totalStreamSessions).toBe(0);

      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 3600, sessionCount: BigInt(1) },
      ]);
      const second = await getStreamerSummary("s_lf_summary", "7d");
      expect(second.totalStreamSessions).toBe(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("should calculate stats correctly for 30d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 10800, sessionCount: BigInt(2) },
      ]);

      const res = await getStreamerSummary("s1", "30d");
      expect(res.totalStreamSessions).toBe(2);
      expect(res.totalStreamHours).toBeCloseTo(3);
      expect(res.avgStreamDurationMinutes).toBe(90);
    });

    it("should handle 90d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 0, sessionCount: BigInt(0) },
      ]);
      const res = await getStreamerSummary("s1", "90d");
      expect(res.range).toBe("90d");
    });

    it("should handle 7d range with correct cutoff", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 3600, sessionCount: BigInt(1) },
      ]);
      const res = await getStreamerSummary("s1", "7d");
      expect(res.range).toBe("7d");
      expect(res.totalStreamHours).toBeCloseTo(1);
    });

    it("should default to 30d when range is not provided", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 0, sessionCount: BigInt(0) },
      ]);
      const res = await getStreamerSummary("s1");
      expect(res.range).toBe("30d");
    });

    it("should return avgStreamDurationMinutes as 0 when sessions is 0", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 0, sessionCount: BigInt(0) },
      ]);
      const res = await getStreamerSummary("s1", "30d");
      expect(res.avgStreamDurationMinutes).toBe(0);
    });

    it("should handle bigint values from raw query", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: BigInt(7200), sessionCount: BigInt(2) },
      ]);
      const res = await getStreamerSummary("s1", "30d");
      expect(res.totalStreamHours).toBeCloseTo(2);
    });

    it("should return from cache on second call (cache hit)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 3600, sessionCount: BigInt(1) },
      ]);

      await getStreamerSummary("s_cache1", "30d");
      await getStreamerSummary("s_cache1", "30d");

      // DB should only be queried once (second call served from cache)
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("only counts ended sessions so live sessions do not drag down the average", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 7200, sessionCount: BigInt(2) },
      ]);

      const res = await getStreamerSummary("s_cb_live", "30d");

      const query = (prisma.$queryRaw as jest.Mock).mock.calls[0][0] as {
        strings: string[];
      };
      expect(query.strings.join("?")).toMatch(/"endedAt" IS NOT NULL/);
      expect(res.avgStreamDurationMinutes).toBe(60);
    });

    it("should treat unknown range as 30d", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { totalSeconds: 0, sessionCount: BigInt(0) },
      ]);
      const res = await getStreamerSummary("s1", "all");
      expect(res.range).toBe("all");
    });
  });

  // ============================================================
  // 同頁 range 統一定義
  // ============================================================
  describe("range cutoff unification (ADQ)", () => {
    // now 固定 2026-03-11T15:30Z；期望值寫死 ISO，不用同一公式重算。
    // 舊滾動視窗 7d cutoff 會是 2026-03-04T15:30Z，與每日圖對不上。
    const cases = [
      ["7d", "2026-03-05T00:00:00.000Z"],
      ["30d", "2026-02-10T00:00:00.000Z"],
      ["90d", "2025-12-12T00:00:00.000Z"],
    ] as const;

    const queryCutoffs = (): string[] =>
      (prisma.$queryRaw as jest.Mock).mock.calls.flatMap((call) =>
        ((call[0] as { values?: unknown[] }).values ?? [])
          .filter((v): v is Date => v instanceof Date)
          .map((v) => v.toISOString())
      );

    it.each(cases)(
      "summary/timeSeries(day)/heatmap/gameStats share the %s calendar cutoff",
      async (range, expected) => {
        jest.useFakeTimers();
        try {
          jest.setSystemTime(new Date("2026-03-11T15:30:00.000Z"));
          const runs: Array<() => Promise<unknown>> = [
            () => getStreamerSummary(`s_adq_summary_${range}`, range),
            () => getStreamerTimeSeries(`s_adq_ts_${range}`, range, "day"),
            () => getStreamerHeatmap(`s_adq_heatmap_${range}`, range),
            () => getStreamerGameStats(`s_adq_game_${range}`, range),
            () => getChannelGameStats(`c_adq_game_${range}`, range),
          ];
          for (const run of runs) {
            jest.clearAllMocks();
            cacheManager.clear();
            (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
            (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
            (prisma.$executeRaw as jest.Mock).mockResolvedValue(0);
            await run();
            expect(queryCutoffs()).toContain(expected);
          }
        } finally {
          jest.useRealTimers();
        }
      }
    );
  });

  // ============================================================
  // getStreamerTimeSeries
  // ============================================================
  describe("getStreamerTimeSeries", () => {
    it("should return empty data array when no channel found", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      const res = await getStreamerTimeSeries("s1", "30d");
      // 精確形狀鎖合約（isEstimated 已移除）
      expect(res).toEqual({ range: "30d", granularity: "day", data: [] });
    });

    // 空值不快取——頻道接回後第二次呼叫須查 DB
    it("does not cache empty time series when channel missing (LF)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce(null);
      const first = await getStreamerTimeSeries("s_lf_ts", "30d");
      expect(first.data).toHaveLength(0);

      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const second = await getStreamerTimeSeries("s_lf_ts", "30d");
      expect(second.data.length).toBeGreaterThan(0);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("should aggregate data by day for 7d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      const dateKey = today.toISOString().split("T")[0];
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { bucketDate: new Date(`${dateKey}T00:00:00.000Z`), totalSeconds: 3600, sessionCount: 1 },
      ]);

      const res = await getStreamerTimeSeries("s1", "7d", "day");
      expect(res.data.length).toBeGreaterThan(0);
      expect(res.granularity).toBe("day");
    });

    it("should match rows whose bucketDate comes back as a Date object", async () => {
      // Prisma $queryRaw 會把 Postgres date 欄位反序列化
      // 成 JS Date（UTC 午夜），不是字串。舊程式直接拿 Date 當 Map key，
      // 永遠比對不到字串 key，整段 time-series 全是 0。
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      const dateKey = today.toISOString().split("T")[0];
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          bucketDate: new Date(`${dateKey}T00:00:00.000Z`),
          totalSeconds: 3600,
          sessionCount: 2,
        },
      ]);

      const res = await getStreamerTimeSeries("s1", "7d", "day");
      const point = res.data.find((d) => d.date === dateKey);
      expect(point).toBeDefined();
      expect(point?.totalHours).toBe(1);
      expect(point?.sessionCount).toBe(2);
    });

    it("should match weekly rows whose bucketDate comes back as a Date object", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      // 取一週前的星期一（UTC 算法；一定落在 90 天範圍的週格子裡）。
      // 舊測試用本地 getDay，時區非 UTC 時算出的週一會差一天。
      const ref = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const d = new Date(ref);
      d.setUTCHours(0, 0, 0, 0);
      const day = d.getUTCDay();
      d.setUTCDate(d.getUTCDate() + (day === 0 ? -6 : 1 - day));
      const mondayKey = d.toISOString().split("T")[0];
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          bucketDate: new Date(`${mondayKey}T00:00:00.000Z`),
          totalSeconds: 7200,
          sessionCount: 3,
        },
      ]);

      const res = await getStreamerTimeSeries("s1", "90d", "week");
      const point = res.data.find((d) => d.date === mondayKey);
      expect(point).toBeDefined();
      expect(point?.totalHours).toBe(2);
      expect(point?.sessionCount).toBe(3);
    });

    it.each(["day", "week"] as const)(
      "%s series only counts ended sessions, same as summary ",
      async (granularity) => {
        (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

        await getStreamerTimeSeries(`s_cb_${granularity}`, "30d", granularity);

        const query = (prisma.$queryRaw as jest.Mock).mock.calls[0][0] as {
          strings: string[];
        };
        expect(query.strings.join("?")).toMatch(/"endedAt" IS NOT NULL/);
      }
    );

    it("should aggregate data by week for 90d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerTimeSeries("s1", "90d", "week");
      expect(res.granularity).toBe("week");
    });

    it("should default to day granularity when not specified", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerTimeSeries("s1", "30d");
      expect(res.granularity).toBe("day");
    });

    it("should default range to 30d when omitted", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerTimeSeries("s_ts_default_range");

      expect(res.range).toBe("30d");
      expect(res.granularity).toBe("day");
    });

    it("should handle unknown range gracefully (treated as 30d)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const res = await getStreamerTimeSeries("s1", "all");
      expect(res.range).toBe("all");
    });

    it("should fill in zero data points for dates with no sessions", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      // No matching rows for any date
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerTimeSeries("s1", "7d", "day");
      // 7-day range should have ~7 data points
      expect(res.data.length).toBeGreaterThanOrEqual(7);
      res.data.forEach((point) => {
        expect(point.totalHours).toBe(0);
        expect(point.sessionCount).toBe(0);
      });
    });

    it("should correctly compute totalHours from totalSeconds", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      // Use a date from 2 days ago to ensure it falls within the 7d range
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const dateKey = twoDaysAgo.toISOString().split("T")[0];
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { bucketDate: new Date(`${dateKey}T00:00:00.000Z`), totalSeconds: 7200, sessionCount: 2 },
      ]);

      const res = await getStreamerTimeSeries("s1_hours", "7d", "day");
      const matchingPoint = res.data.find((d) => d.date === dateKey);
      // The matching point should have totalHours = 2 (7200/3600)
      expect(matchingPoint).toBeDefined();
      if (matchingPoint) {
        expect(matchingPoint.totalHours).toBeCloseTo(2);
      }
    });

    it("should return weekly time series with correct structure", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const now = new Date();
      const weekKey = now.toISOString().split("T")[0];
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { bucketDate: new Date(`${weekKey}T00:00:00.000Z`), totalSeconds: 3600, sessionCount: 1 },
      ]);

      const res = await getStreamerTimeSeries("s1", "90d", "week");
      expect(res.granularity).toBe("week");
      expect(res.data.length).toBeGreaterThan(0);
      res.data.forEach((point) => {
        expect(point).toHaveProperty("date");
        expect(point).toHaveProperty("totalHours");
        expect(point).toHaveProperty("sessionCount");
      });
    });

    it("should map weekly aggregate row values when bucketDate matches week key", async () => {
      // 舊測試用 `now - 7d` 配本地 getDay 算 weekKey。新的 cutoff
      // 是今天午夜往前 6 天：當天是週日時，`now-7d` 落在上上週日、對應兩週前的
      // 週一，新 cutoff 卻落在上週一，算出的 key 不在 map 裡。改用 fake timers
      // 固定在週日與週一，key 一律用 UTC 算。
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      jest.useFakeTimers();
      try {
        // 週日 2026-03-08：7d 範圍從上週一 2026-03-02 開始，只跨 1 週。
        jest.setSystemTime(new Date("2026-03-08T12:00:00.000Z"));
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([
          { bucketDate: new Date("2026-03-02T00:00:00.000Z"), totalSeconds: 7200, sessionCount: 3 },
        ]);
        const sundayRes = await getStreamerTimeSeries("s_weekly_match_sun", "7d", "week");
        const sundayPoint = sundayRes.data.find((entry) => entry.date === "2026-03-02");
        expect(sundayPoint).toBeDefined();
        expect(sundayPoint?.totalHours).toBe(2);
        expect(sundayPoint?.sessionCount).toBe(3);
        expect(sundayRes.data).toHaveLength(1);

        // 週一 2026-03-09：7d 範圍從 2026-03-03 開始，跨 2026-03-02 與
        // 2026-03-09 兩週（ceil((now-cutoff)/WEEK) 會錯算成 1 週）。
        // 注意：streamerId 換一個，否則第二次呼叫會命中第一次的快取。
        jest.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([
          { bucketDate: new Date("2026-03-09T00:00:00.000Z"), totalSeconds: 3600, sessionCount: 1 },
        ]);
        const mondayRes = await getStreamerTimeSeries("s_weekly_match_mon", "7d", "week");
        expect(mondayRes.data).toHaveLength(2);
        expect(mondayRes.data.map((entry) => entry.date)).toEqual(["2026-03-02", "2026-03-09"]);
        const mondayPoint = mondayRes.data.find((entry) => entry.date === "2026-03-09");
        expect(mondayPoint).toBeDefined();
        expect(mondayPoint?.totalHours).toBe(1);
        expect(mondayPoint?.sessionCount).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it("should return exactly N daily points ending today (M3)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      jest.useFakeTimers();
      try {
        // 週三 2026-03-11 15:30 UTC：7d 應為 03-05～03-11，剛好 7 點、最後一點是今天。
        jest.setSystemTime(new Date("2026-03-11T15:30:00.000Z"));
        const res = await getStreamerTimeSeries("s_daily_exact", "7d", "day");
        expect(res.data.map((entry) => entry.date)).toEqual([
          "2026-03-05",
          "2026-03-06",
          "2026-03-07",
          "2026-03-08",
          "2026-03-09",
          "2026-03-10",
          "2026-03-11",
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it("should build weekly buckets correctly when start date is Sunday", async () => {
      jest.useFakeTimers();
      try {
        jest.setSystemTime(new Date("2026-03-08T12:00:00.000Z")); // Sunday
        (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

        const res = await getStreamerTimeSeries("s_weekly_sunday", "7d", "week");

        expect(res.granularity).toBe("week");
        expect(res.data.length).toBeGreaterThan(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("should keep existing weekly bucket key when duplicate key is generated", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const isoSpy = jest
        .spyOn(Date.prototype, "toISOString")
        .mockReturnValue("2026-01-05T00:00:00.000Z");

      try {
        const res = await getStreamerTimeSeries("s_weekly_duplicate_key", "90d", "week");

        expect(res.granularity).toBe("week");
        expect(res.data.length).toBe(1);
      } finally {
        isoSpy.mockRestore();
      }
    });

    it("should serve from cache on second call", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      await getStreamerTimeSeries("s_ts_cache", "7d", "day");
      await getStreamerTimeSeries("s_ts_cache", "7d", "day");

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // getStreamerHeatmap
  // ============================================================
  describe("getStreamerHeatmap", () => {
    beforeEach(() => {
      // fallback 計數每案例歸零，斷言精確次數不靠執行順序
      resetHeatmapWarnThrottleForTests();
      // loadHeatmapAggregate uses $queryRaw: return empty array to force recalculation
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRaw as jest.Mock).mockResolvedValue(0);
    });

    it("should return empty data when channel not found", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      const res = await getStreamerHeatmap("s1", "30d");
      // 精確形狀鎖合約（maxValue/minValue 已移除）
      expect(res).toEqual({ range: "30d", data: [] });
    });

    it("should generate 7*24 heatmap matrix with zero data", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerHeatmap("s1", "30d");
      expect(res.data).toHaveLength(7 * 24);
      expect(res.data.every((cell) => cell.value === 0)).toBe(true);
      // cells 路徑形狀同樣鎖死，不帶 maxValue/minValue
      expect(Object.keys(res).sort()).toEqual(["data", "range"]);
    });

    it("should build heatmap matrix with session data (fallback path)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const sundayMorning = new Date("2025-12-14T10:00:00Z");

      // First $queryRaw: loadHeatmapAggregate -> []
      // Second $queryRaw: buildHeatmapFromSessionsSql -> throws, triggers fallback
      (prisma.$queryRaw as jest.Mock)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error("SQL failed"));

      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        { durationSeconds: 3600, startedAt: sundayMorning },
      ]);

      const res = await getStreamerHeatmap("s1", "30d");
      expect(res.data).toHaveLength(7 * 24);
      // fallback 唯一數值斷言改驗 cells 本身（週日 10 時 1 小時）
      const nonzero = res.data.filter((cell) => cell.value !== 0);
      expect(nonzero).toEqual([{ dayOfWeek: 0, hour: 10, value: 1 }]);
      // fallback 觸發必須可觀測，pg 測試靠此計數分辨主路徑
      expect(getHeatmapSqlFallbackCountForTests()).toBe(1);
    });

    it("should fall back when SQL heatmap rows have drifted shape", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      (prisma.$queryRaw as jest.Mock)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ dayOfWeek: "bad", hour: "10", totalHours: "1.2" }]);
      // 2025-12-15 是週一；形狀漂移丟錯後走 sessions fallback
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        { durationSeconds: 3600, startedAt: new Date("2025-12-15T10:00:00Z") },
      ]);

      const res = await getStreamerHeatmap("s1_sql_rows", "30d");
      const validCell = res.data.find((cell) => cell.dayOfWeek === 1 && cell.hour === 10);

      expect(validCell?.value).toBe(1);
      expect(getHeatmapSqlFallbackCountForTests()).toBe(1);
      expect(res.data).toHaveLength(7 * 24);
    });

    it("should skip fallback sessions with non-positive duration", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      (prisma.$queryRaw as jest.Mock)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error("SQL failed"));

      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        { durationSeconds: 0, startedAt: new Date("2025-01-01T10:00:00Z") },
      ]);

      const res = await getStreamerHeatmap("s1_zero_duration", "30d");

      expect(res.data).toHaveLength(7 * 24);
      expect(res.data.every((cell) => cell.value === 0)).toBe(true);
    });

    it("should treat null duration as 0 in fallback sessions", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      (prisma.$queryRaw as jest.Mock)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error("SQL failed"));

      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        { durationSeconds: null, startedAt: new Date("2025-01-01T10:00:00Z") },
      ]);

      const res = await getStreamerHeatmap("s1_null_duration", "30d");

      expect(res.data).toHaveLength(7 * 24);
      expect(res.data.every((cell) => cell.value === 0)).toBe(true);
    });

    it("should continue when aggregate query throws and fall back to SQL build", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock)
        .mockRejectedValueOnce(new Error("aggregate query failed"))
        .mockResolvedValueOnce([]);

      const res = await getStreamerHeatmap("s1_agg_error", "30d");

      expect(res.data).toHaveLength(7 * 24);
    });

    // 降級路徑不再空 catch 吞錯，記 warn 且節流。
    it("should log throttled warnings when aggregate read/write and SQL build fail", async () => {
      resetHeatmapWarnThrottleForTests();
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRaw as jest.Mock).mockRejectedValue(new Error("persist failed"));

      for (let i = 0; i < 2; i += 1) {
        (prisma.$queryRaw as jest.Mock)
          .mockRejectedValueOnce(new Error("aggregate query failed"))
          .mockRejectedValueOnce(new Error("SQL failed"));
        const res = await getStreamerHeatmap(`s1_warn_${i}`, "30d");
        expect(res.data).toHaveLength(7 * 24);
      }

      const messages = warnSpy.mock.calls
        .filter((call) => call[0] === "StreamerHeatmap")
        .map((call) => call[1]);
      // 每種失敗各一行，第二次請求在節流期間內不再重複
      expect(messages).toEqual([
        "讀取 heatmap 聚合表失敗，改為即時計算",
        "heatmap SQL 聚合失敗，改用 fallback 計算",
        "寫入 heatmap 聚合表失敗",
      ]);
      warnSpy.mockRestore();
    });

    it("should use 7d range correctly", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerHeatmap("s1", "7d");
      expect(res.range).toBe("7d");
    });

    it("should use 90d range correctly", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerHeatmap("s1", "90d");
      expect(res.range).toBe("90d");
    });

    it("should default to 30d range when not provided", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerHeatmap("s1");
      expect(res.range).toBe("30d");
    });

    it("should return aggregate cache when it has complete 168 rows within TTL", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      const now = Date.now();
      const recentDate = new Date(now - 5 * 60 * 1000); // 5 minutes ago (within 10min TTL)

      // Build 168 rows (7 days * 24 hours)
      const aggregateRows: Array<{
        dayOfWeek: number;
        hour: number;
        totalHours: number;
        updatedAt: Date;
      }> = [];
      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          aggregateRows.push({
            dayOfWeek: day,
            hour,
            totalHours: 1.5,
            updatedAt: recentDate,
          });
        }
      }

      (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce(aggregateRows);

      const res = await getStreamerHeatmap("s1_agg", "30d");
      // loadHeatmapAggregate returned valid data -> should be used directly
      expect(res.data).toHaveLength(7 * 24);
      // session findMany should NOT have been called since we hit the aggregate
      expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
    });

    it("should accept aggregate updatedAt as recent ISO string", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      const recentIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      const aggregateRows: Array<{
        dayOfWeek: number;
        hour: number;
        totalHours: number;
        updatedAt: string;
      }> = [];

      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          aggregateRows.push({
            dayOfWeek: day,
            hour,
            totalHours: 0.4,
            updatedAt: recentIso,
          });
        }
      }

      (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce(aggregateRows);

      const res = await getStreamerHeatmap("s1_agg_string_date", "30d");

      expect(res.data).toHaveLength(7 * 24);
      expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
    });

    it("should ignore invalid aggregate updatedAt and fall back", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      const invalidRows: Array<{
        dayOfWeek: number;
        hour: number;
        totalHours: number;
        updatedAt: string;
      }> = [];

      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          invalidRows.push({
            dayOfWeek: day,
            hour,
            totalHours: 1,
            updatedAt: "not-a-date",
          });
        }
      }

      (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce(invalidRows).mockResolvedValueOnce([]);

      const res = await getStreamerHeatmap("s1_agg_invalid_date", "30d");

      expect(res.data).toHaveLength(7 * 24);
    });

    // 聚合未過 TTL 但有更新的已結束場次時視為過期
    it("ignores aggregate when a session ended after it was computed (LS)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const recentDate = new Date(Date.now() - 5 * 60 * 1000);
      const aggregateRows = Array.from({ length: 7 * 24 }, (_, i) => ({
        dayOfWeek: Math.floor(i / 24),
        hour: i % 24,
        totalHours: 9,
        updatedAt: recentDate,
      }));
      (prisma.$queryRaw as jest.Mock)
        .mockResolvedValueOnce(aggregateRows)
        .mockResolvedValueOnce([{ maxUpdatedAt: new Date(Date.now() - 60 * 1000) }])
        .mockResolvedValueOnce([]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerHeatmap("s1_agg_ls", "30d");

      expect(res.data).toHaveLength(7 * 24);
      // 聚合值 9 全被忽略的唯一證明改驗 cells 全零
      expect(res.data.every((cell) => cell.value === 0)).toBe(true);
    });

    it("should fallback to SQL query when aggregate is stale (old updatedAt)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      const staleDate = new Date(Date.now() - 20 * 60 * 1000); // 20 minutes ago (stale)

      const staleRows: Array<{
        dayOfWeek: number;
        hour: number;
        totalHours: number;
        updatedAt: Date;
      }> = [];
      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          staleRows.push({
            dayOfWeek: day,
            hour,
            totalHours: 1.0,
            updatedAt: staleDate,
          });
        }
      }

      // First call: loadHeatmapAggregate returns stale rows -> null
      // Second call: buildHeatmapFromSessionsSql returns data
      (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce(staleRows).mockResolvedValueOnce([]); // SQL heatmap returns empty

      const res = await getStreamerHeatmap("s1_stale", "30d");
      expect(res.data).toHaveLength(7 * 24);
    });
  });

  // ============================================================
  // getStreamerGameStats
  // ============================================================
  describe("getStreamerGameStats", () => {
    beforeEach(() => {
      cacheManager.clear();
    });

    it("should return empty array when channel not found", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      const res = await getStreamerGameStats("s1", "30d");
      expect(res).toEqual([]);
    });

    // 空陣列不快取——頻道接回後第二次呼叫須拿到真資料
    it("does not cache empty game stats when channel missing (LF)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce(null);
      expect(await getStreamerGameStats("s_lf_game", "30d")).toEqual([]);

      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "Minecraft",
          totalSeconds: 3600,
          weightedViewersSum: 3600,
          peakViewers: 10,
          streamCount: 1,
        },
      ]);
      const second = await getStreamerGameStats("s_lf_game", "30d");
      expect(second).toHaveLength(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("should return game stats with correct calculations for 30d", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "Minecraft",
          totalSeconds: 7200,
          weightedViewersSum: 14400,
          peakViewers: 500,
          streamCount: 2,
        },
      ]);

      const res = await getStreamerGameStats("s1", "30d");
      expect(res).toHaveLength(1);
      expect(res[0]!.gameName).toBe("Minecraft");
      expect(res[0]!.totalHours).toBeCloseTo(2);
      expect(res[0]!.avgViewers).toBe(2); // 14400/7200
      expect(res[0]!.peakViewers).toBe(500);
      expect(res[0]!.streamCount).toBe(2);
      expect(res[0]!.percentage).toBe(100);
    });

    it("should handle 7d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerGameStats("s1", "7d");
      expect(res).toEqual([]);
    });

    it("should handle 90d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerGameStats("s1", "90d");
      expect(res).toEqual([]);
    });

    it("should return multiple games sorted by totalHours descending", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "GameA",
          totalSeconds: 3600,
          weightedViewersSum: 1800,
          peakViewers: 100,
          streamCount: 1,
        },
        {
          gameName: "GameB",
          totalSeconds: 7200,
          weightedViewersSum: 3600,
          peakViewers: 200,
          streamCount: 2,
        },
      ]);

      const res = await getStreamerGameStats("s1_multi", "30d");
      expect(res[0]!.gameName).toBe("GameB"); // higher hours first
      expect(res[1]!.gameName).toBe("GameA");
    });

    it("should calculate percentage correctly across multiple games", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "GameA",
          totalSeconds: 3600,
          weightedViewersSum: 0,
          peakViewers: 0,
          streamCount: 1,
        },
        {
          gameName: "GameB",
          totalSeconds: 3600,
          weightedViewersSum: 0,
          peakViewers: 0,
          streamCount: 1,
        },
      ]);

      const res = await getStreamerGameStats("s1_pct", "30d");
      expect(res[0]!.percentage).toBeCloseTo(50);
      expect(res[1]!.percentage).toBeCloseTo(50);
    });

    it("should serve from cache on second call", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      await getStreamerGameStats("s_game_cache", "30d");
      await getStreamerGameStats("s_game_cache", "30d");

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("should handle avgViewers as 0 when totalSeconds is 0", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "NoStream",
          totalSeconds: 0,
          weightedViewersSum: 0,
          peakViewers: 0,
          streamCount: 1,
        },
      ]);

      const res = await getStreamerGameStats("s1_zero", "30d");
      expect(res[0]!.avgViewers).toBe(0);
    });

    it("should default range to 30d when omitted", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getStreamerGameStats("s_default_game_range");

      expect(res).toEqual([]);
    });
  });

  // ============================================================
  // getChannelGameStats
  // ============================================================
  describe("getChannelGameStats", () => {
    beforeEach(() => {
      cacheManager.clear();
    });

    it("should return empty array when no data", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const res = await getChannelGameStats("ch1", "30d");
      expect(res).toEqual([]);
    });

    it("should return game stats for a channel", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "Fortnite",
          totalSeconds: 3600,
          weightedViewersSum: 1800,
          peakViewers: 300,
          streamCount: 1,
        },
      ]);

      const res = await getChannelGameStats("ch1_game", "7d");
      expect(res).toHaveLength(1);
      expect(res[0]!.gameName).toBe("Fortnite");
    });

    it("should handle 7d range", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const res = await getChannelGameStats("ch1", "7d");
      expect(res).toEqual([]);
    });

    it("should handle 90d range", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const res = await getChannelGameStats("ch1", "90d");
      expect(res).toEqual([]);
    });

    it("should convert bigint and null values from aggregate rows", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          gameName: "StringGame",
          totalSeconds: BigInt(3600),
          weightedViewersSum: null,
          peakViewers: null,
          streamCount: BigInt(2),
        },
      ]);

      const res = await getChannelGameStats("ch1_strings", "30d");

      expect(res[0]).toEqual(
        expect.objectContaining({
          gameName: "StringGame",
          totalHours: 1,
          avgViewers: 0,
          peakViewers: 0,
          streamCount: 2,
          percentage: 100,
        })
      );
    });

    it("should default range to 30d when omitted", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const res = await getChannelGameStats("ch_default_game_range");

      expect(res).toEqual([]);
    });

    it("excludes live (unended) sessions from game stats", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      await getChannelGameStats("ch_ended_only", "30d");

      const query = (prisma.$queryRaw as jest.Mock).mock.calls[0][0] as { strings: string[] };
      expect(query.strings.join(" ")).toContain('AND "endedAt" IS NOT NULL');
    });
  });

  // ============================================================
  // getChannelGameStatsAndViewerTrendsForRange
  // ============================================================
  describe("getChannelGameStatsAndViewerTrendsForRange", () => {
    // 沒有採樣與真的 0 人在數值欄都是 0，只有 hasViewerSamples 分得開
    it("flags sessions without viewer samples instead of passing them off as 0 viewers", async () => {
      const session = (id: string, avgViewers: number | null, durationSeconds: number) => ({
        id,
        startedAt: new Date("2026-03-10T02:00:00.000Z"),
        title: id,
        category: "Chess",
        avgViewers,
        peakViewers: avgViewers,
        durationSeconds,
      });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        session("unsampled", null, 90),
        session("empty-room", 0, 3600),
        session("short", 80, 120),
      ]);

      const { viewerTrends } = await getChannelGameStatsAndViewerTrendsForRange(
        "ch_samples",
        new Date("2026-03-10T00:00:00.000Z"),
        new Date("2026-03-11T00:00:00.000Z")
      );

      expect(viewerTrends).toEqual([
        expect.objectContaining({
          sessionId: "unsampled",
          hasViewerSamples: false,
          avgViewers: 0,
          peakViewers: 0,
        }),
        expect.objectContaining({
          sessionId: "empty-room",
          hasViewerSamples: true,
          avgViewers: 0,
          peakViewers: 0,
        }),
        // 2 分鐘四捨五入成 0 小時，平均觀眾仍照實帶出
        expect.objectContaining({
          sessionId: "short",
          hasViewerSamples: true,
          avgViewers: 80,
          durationHours: 0,
        }),
      ]);
    });
  });

  // ============================================================
  // getStreamerVideos
  // ============================================================
  describe("getStreamerVideos", () => {
    it("should return paginated video list", async () => {
      const mockVideos = [
        {
          id: "v1",
          twitchVideoId: "tw1",
          title: "Stream VOD",
          description: "desc",
          url: "http://twitch.tv/v1",
          thumbnailUrl: null,
          viewCount: 100,
          duration: "1h",
          language: "zh",
          type: "archive",
          createdAt: new Date(),
          publishedAt: new Date(),
        },
      ];
      (prisma.video.findMany as jest.Mock).mockResolvedValue(mockVideos);
      (prisma.video.count as jest.Mock).mockResolvedValue(1);

      const res = await getStreamerVideos("s1");
      expect(res.data).toHaveLength(1);
      expect(res.total).toBe(1);
      expect(res.page).toBe(1);
      expect(res.totalPages).toBe(1);
    });

    it("should handle page 2 with limit 10", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(25);

      const res = await getStreamerVideos("s1", 10, 2);
      expect(res.page).toBe(2);
      expect(res.totalPages).toBe(3); // ceil(25/10)
    });

    it("should return empty list when no videos", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(null);

      const res = await getStreamerVideos("s1");
      expect(res.data).toHaveLength(0);
      expect(res.total).toBe(0);
      expect(res.totalPages).toBe(0);
    });

    it("should skip sync when hasRecentSyncAttempt is true (line 837 branch)", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);

      // Pre-set the sync throttle cache so the sync is skipped
      cacheManager.set("streamer:s1:videos:sync-attempted", true, 120);

      const res = await getStreamerVideos("s1");
      expect(res.data).toHaveLength(0);
      expect(twurpleVideoService.syncVideos).not.toHaveBeenCalled();
    });

    it("should trigger one-time sync and refetch when first page is empty", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "v1",
          twitchVideoId: "tw1",
          title: "Synced VOD",
          description: null,
          url: "http://twitch.tv/v1",
          thumbnailUrl: null,
          viewCount: 12,
          duration: "1h",
          language: "en",
          type: "archive",
          createdAt: new Date(),
          publishedAt: new Date(),
        },
      ]);
      (prisma.video.count as jest.Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ twitchUserId: "tw-user-1" });

      const res = await getStreamerVideos("s1");

      expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("tw-user-1", "s1");
      expect(prisma.video.findMany).toHaveBeenCalledTimes(2);
      expect(res.total).toBe(1);
      expect(res.data).toHaveLength(1);
    });

    // 並行首頁請求共用同一次 sync，且 sync 開始前就寫節流 key
    it("coalesces concurrent first-page syncs per streamer and throttles before sync (EM)", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ twitchUserId: "tw-user-1" });
      let resolveSync!: () => void;
      (twurpleVideoService.syncVideos as jest.Mock).mockImplementationOnce(
        () => new Promise<void>((resolve) => (resolveSync = resolve))
      );

      const first = getStreamerVideos("s1");
      const second = getStreamerVideos("s1");
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(1);
      expect(cacheManager.get("streamer:s1:videos:sync-attempted")).toBe(true);

      resolveSync();
      await Promise.all([first, second]);
      // 兩個請求都等到 sync 完、各自重查一次
      expect(prisma.video.findMany).toHaveBeenCalledTimes(4);

      // in-flight 結束後，節流 key 仍擋住下一輪
      await getStreamerVideos("s1");
      expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(1);
    });

    it("keeps the throttle key when the sync rejects so retries do not hammer Twitch (EM)", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ twitchUserId: "tw-user-1" });
      (twurpleVideoService.syncVideos as jest.Mock).mockRejectedValueOnce(new Error("helix down"));

      // sync 失敗回空清單不拋錯，節流 key 保留防連打
      await expect(getStreamerVideos("s1")).resolves.toMatchObject({ total: 0 });
      await expect(getStreamerVideos("s1")).resolves.toMatchObject({ total: 0 });
      expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(1);
    });

    it("should default to limit=20 page=1", async () => {
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);

      await getStreamerVideos("s1");

      expect(prisma.video.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 20, skip: 0 })
      );
    });
  });

  // ============================================================
  // getStreamerClips
  // ============================================================
  describe("getStreamerClips", () => {
    it("should return paginated clip list", async () => {
      const mockClips = [
        {
          id: "cl1",
          twitchClipId: "twcl1",
          creatorName: "ClipCreator",
          title: "Epic Clip",
          url: "http://clips.twitch.tv/cl1",
          embedUrl: "http://clips.twitch.tv/embed/cl1",
          thumbnailUrl: null,
          viewCount: 500,
          duration: 30,
          createdAt: new Date(),
        },
      ];
      (prisma.clip.findMany as jest.Mock).mockResolvedValue(mockClips);
      (prisma.clip.count as jest.Mock).mockResolvedValue(1);

      const res = await getStreamerClips("s1");
      expect(res.data).toHaveLength(1);
      expect(res.total).toBe(1);
      expect(res.page).toBe(1);
      expect(res.totalPages).toBe(1);
    });

    it("should handle page 3 with limit 5", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.clip.count as jest.Mock).mockResolvedValue(15);

      const res = await getStreamerClips("s1", 5, 3);
      expect(res.page).toBe(3);
      expect(res.totalPages).toBe(3);
    });

    it("should return empty list when no clips", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.clip.count as jest.Mock).mockResolvedValue(0);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(null);

      const res = await getStreamerClips("s1");
      expect(res.data).toHaveLength(0);
      expect(res.totalPages).toBe(0);
    });

    it("should skip sync when hasRecentSyncAttempt is true (line 888 branch)", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.clip.count as jest.Mock).mockResolvedValue(0);

      // Pre-set the sync throttle cache so the sync is skipped
      cacheManager.set("streamer:s1:clips:sync-attempted", true, 120);

      const res = await getStreamerClips("s1");
      expect(res.data).toHaveLength(0);
      expect(twurpleVideoService.syncClips).not.toHaveBeenCalled();
    });

    // clips 也合併 in-flight，且不與同實況主的 videos sync 共用
    it("coalesces concurrent clip syncs separately from video syncs (EM)", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.clip.count as jest.Mock).mockResolvedValue(0);
      (prisma.video.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.video.count as jest.Mock).mockResolvedValue(0);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ twitchUserId: "tw-user-1" });
      (twurpleVideoService.syncClips as jest.Mock).mockResolvedValue(undefined);
      (twurpleVideoService.syncVideos as jest.Mock).mockResolvedValue(undefined);

      await Promise.all([getStreamerClips("s1"), getStreamerClips("s1"), getStreamerVideos("s1")]);

      expect(twurpleVideoService.syncClips).toHaveBeenCalledTimes(1);
      expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(1);
    });

    it("should trigger one-time clip sync and refetch when first page is empty", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "cl1",
          twitchClipId: "twcl1",
          creatorName: "Creator",
          title: "Synced Clip",
          url: "http://clips.twitch.tv/cl1",
          embedUrl: "http://clips.twitch.tv/embed/cl1",
          thumbnailUrl: null,
          viewCount: 99,
          duration: 25,
          createdAt: new Date(),
        },
      ]);
      (prisma.clip.count as jest.Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ twitchUserId: "tw-user-1" });

      const res = await getStreamerClips("s1");

      expect(twurpleVideoService.syncClips).toHaveBeenCalledWith("tw-user-1", "s1");
      expect(prisma.clip.findMany).toHaveBeenCalledTimes(2);
      expect(res.total).toBe(1);
      expect(res.data).toHaveLength(1);
    });

    it("should default to limit=20 page=1", async () => {
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.clip.count as jest.Mock).mockResolvedValue(0);

      await getStreamerClips("s1");

      expect(prisma.clip.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 20, skip: 0 })
      );
    });
  });
});
