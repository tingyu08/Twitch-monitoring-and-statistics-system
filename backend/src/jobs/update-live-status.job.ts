/**
 * AEC（rescore-2 #1）：本檔為薄 facade，實作拆至職責模組：
 * - update-live-status-config.ts：env/常數
 * - update-live-status.types.ts：型別
 * - update-live-status-transitions.ts：重啟/中斷抑制、寬限、防抖狀態
 * - update-live-status-classify.ts：分類、輪詢群組、檢查時間候選
 * - update-live-status.repository.ts：DB 讀寫與批次更新 SQL
 * - update-live-status-broadcast.ts：快取失效與開/關台推播
 * - update-live-status-runner.ts：cron、整輪流程、看門狗
 * 公開 API 與行為不變，呼叫端零修改。
 */
export {
  MODULE_LOADED_AT_MS,
  STREAM_OFFLINE_OBSERVATION_GAP_MS,
  STREAM_ONLINE_STALE_MS,
  isHelixTransitionWithinGrace,
  isStreamStartedBeforeModuleLoad,
  resetLastObservedLiveAtForTests,
  shouldSuppressStaleOffline,
  shouldSuppressStaleOnline,
} from "./update-live-status-transitions";
export {
  affectsFollowedChannelsList,
  getApiBatchSize,
  hasStreamMetadataChanged,
  selectCheckUpdateCandidates,
} from "./update-live-status-classify";
export {
  buildChangedChannelUpdateQuery,
  mergeChannelUpdates,
} from "./update-live-status.repository";
export { startUpdateLiveStatusJob, updateLiveStatusFn } from "./update-live-status-runner";
