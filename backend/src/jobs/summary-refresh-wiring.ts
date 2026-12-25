/**
 * 摘要刷新 handler 註冊（第 6 輪審查 WI / ARC-7）。
 *
 * 佇列本體在 services/summary-refresh-queue.service.ts，但實際刷新
 * 實作在 modules/viewer（與 viewer 查詢共用快取）與 jobs/
 * update-live-status，services 依 ARC-2 不得 import 兩者，改由本檔
 * 注入。任何會入列的入口（sync-user-follows、update-lifetime-stats）
 * 都 side-effect import 本檔，確保 handler 必定已註冊——包括只
 * import update-lifetime 的 scripts/recompute-lifetime-stats。
 * 檔名不用 .job.ts 結尾，避免 jobs-index 目錄清單誤判為未註冊 job。
 */

// ARC-2 例外：摘要刷新實作在 modules/viewer/viewer.service（與 viewer 查詢共用快取），暫留。
// eslint-disable-next-line no-restricted-imports
import { refreshViewerChannelSummaryForViewer } from "../modules/viewer/viewer.service";
import { registerSummaryRefreshHandlers } from "../services/summary-refresh-queue.service";

registerSummaryRefreshHandlers({
  refreshSummary: refreshViewerChannelSummaryForViewer,
  refreshLiveStatus: async () => {
    const { updateLiveStatusFn } = await import("./update-live-status.job");
    await updateLiveStatusFn();
  },
});
