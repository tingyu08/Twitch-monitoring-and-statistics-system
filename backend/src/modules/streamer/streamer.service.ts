/**
 * streamer 服務 facade（ADZ，rescore-2 #1 拆分）：實作已依職責拆到同目錄
 * 模組，本檔 re-export 公開 API 與型別，呼叫端零修改；內部模組不得
 * import 本檔（避免循環），streamer-stats.service 等呼叫端繼續 import
 * 本檔（測試 mock 的也是本檔，改走子模組會繞過 mock）。
 * - streamer-summary.service：getStreamerSummary、getStreamerTimeSeries
 * - streamer-heatmap.service：getStreamerHeatmap、resetHeatmapWarnThrottleForTests、
 *   getHeatmapSqlFallbackCountForTests
 * - streamer-game-stats.service：遊戲統計與觀看趨勢（與公開頻道統計的
 *   streamer-stats.service 不同檔）
 * - streamer-content.service：getStreamerVideos、getStreamerClips
 * - streamer.helpers / streamer.types：共用純函式、公開型別
 * 注意：re-export 的 getter 不可重設，勿對本檔匯出用 jest.spyOn。
 */
export { getStreamerSummary, getStreamerTimeSeries } from "./streamer-summary.service";
export {
  getHeatmapSqlFallbackCountForTests,
  getStreamerHeatmap,
  resetHeatmapWarnThrottleForTests,
} from "./streamer-heatmap.service";
export {
  getChannelGameStats,
  getChannelGameStatsAndViewerTrendsForRange,
  getStreamerGameStats,
} from "./streamer-game-stats.service";
export { getStreamerClips, getStreamerVideos } from "./streamer-content.service";
export type {
  GameStats,
  HeatmapCell,
  HeatmapResponse,
  StreamerSummary,
  TimeSeriesDataPoint,
  TimeSeriesResponse,
  ViewerTrendPoint,
} from "./streamer.types";
