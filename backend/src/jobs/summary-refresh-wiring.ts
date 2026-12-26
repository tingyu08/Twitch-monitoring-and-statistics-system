/**
 * 摘要刷新 handler 註冊（第 6 輪審查 WI / ARC-7）。
 *
 * 佇列本體在 services/summary-refresh-queue.service.ts，摘要刷新
 * 實作已下移 services/viewer-summary-refresh.service（AEQ #58）；
 * refreshLiveStatus 在 jobs/update-live-status，services 依 ARC-2
 * 不得 import jobs，改由本檔注入。任何會入列的入口（sync-user-follows、update-lifetime-stats）
 * 都 side-effect import 本檔，確保 handler 必定已註冊——包括只
 * import update-lifetime 的 scripts/recompute-lifetime-stats。
 * 檔名不用 .job.ts 結尾，避免 jobs-index 目錄清單誤判為未註冊 job。
 */

import { refreshViewerChannelSummaryForViewer } from "../services/viewer-summary-refresh.service";
import { registerSummaryRefreshHandlers } from "../services/summary-refresh-queue.service";

registerSummaryRefreshHandlers({
  refreshSummary: refreshViewerChannelSummaryForViewer,
  refreshLiveStatus: async () => {
    const { updateLiveStatusFn } = await import("./update-live-status.job");
    await updateLiveStatusFn();
  },
});
