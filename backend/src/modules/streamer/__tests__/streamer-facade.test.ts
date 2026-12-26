// ADZ（rescore-2 #1）：streamer.service 拆分接線測試——facade re-export
// 必須與各職責模組的實作同一參考，呼叫端零修改且不漏公開 API。
jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
    join: (parts: unknown[]) => parts,
  },
  PrismaClient: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../../../db/prisma", () => ({ prisma: {} }));
jest.mock("../../../services/twitch-video.service", () => ({
  twurpleVideoService: { syncVideos: jest.fn(), syncClips: jest.fn() },
}));

import * as facade from "../streamer.service";
import type {
  GameStats,
  HeatmapCell,
  HeatmapResponse,
  StreamerSummary,
  TimeSeriesDataPoint,
  TimeSeriesResponse,
  ViewerTrendPoint,
} from "../streamer.service";

// 型別守衛：7 個公開型別漏 re-export 時 tsc（tsconfig.test.json）會擋。
type _FacadeTypes = [
  StreamerSummary,
  TimeSeriesDataPoint,
  TimeSeriesResponse,
  HeatmapCell,
  HeatmapResponse,
  GameStats,
  ViewerTrendPoint,
];
import * as summary from "../streamer-summary.service";
import * as heatmap from "../streamer-heatmap.service";
import * as gameStats from "../streamer-game-stats.service";
import * as content from "../streamer-content.service";

describe("streamer.service facade wiring (ADZ)", () => {
  it("exports exactly the 10 public functions", () => {
    expect(Object.keys(facade).sort()).toEqual(
      [
        "getChannelGameStats",
        "getHeatmapSqlFallbackCountForTests",
        "getChannelGameStatsAndViewerTrendsForRange",
        "getStreamerClips",
        "getStreamerGameStats",
        "getStreamerHeatmap",
        "getStreamerSummary",
        "getStreamerTimeSeries",
        "getStreamerVideos",
        "resetHeatmapWarnThrottleForTests",
      ].sort()
    );
  });

  it("re-exports summary/time-series implementations", () => {
    expect(facade.getStreamerSummary).toBe(summary.getStreamerSummary);
    expect(facade.getStreamerTimeSeries).toBe(summary.getStreamerTimeSeries);
  });

  it("re-exports heatmap implementations", () => {
    expect(facade.getStreamerHeatmap).toBe(heatmap.getStreamerHeatmap);
    expect(facade.resetHeatmapWarnThrottleForTests).toBe(heatmap.resetHeatmapWarnThrottleForTests);
    expect(facade.getHeatmapSqlFallbackCountForTests).toBe(
      heatmap.getHeatmapSqlFallbackCountForTests
    );
  });

  it("re-exports game-stats implementations", () => {
    expect(facade.getStreamerGameStats).toBe(gameStats.getStreamerGameStats);
    expect(facade.getChannelGameStats).toBe(gameStats.getChannelGameStats);
    expect(facade.getChannelGameStatsAndViewerTrendsForRange).toBe(
      gameStats.getChannelGameStatsAndViewerTrendsForRange
    );
  });

  it("re-exports content implementations", () => {
    expect(facade.getStreamerVideos).toBe(content.getStreamerVideos);
    expect(facade.getStreamerClips).toBe(content.getStreamerClips);
  });
});
