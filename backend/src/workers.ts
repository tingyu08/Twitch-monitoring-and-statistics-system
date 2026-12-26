/**
 * 背景佇列 worker 的集中啟動點。
 *
 * 以前 data-export worker 在 ViewerPrivacyController constructor、
 * revenue-sync worker 在 sync-subscriptions.job 模組層級註冊，
 * import API 路由／job 模組就啟動 worker（測試與工具腳本也會）。
 * 現在兩者都由 server.ts 明確呼叫 startWorkers() 才註冊；
 * import 本模組本身不啟動任何 worker。
 */
import { processRevenueSyncJob } from "./jobs/sync-subscriptions.job";
import { revenueService } from "./modules/streamer/revenue.service";
import { dataExportService } from "./services/data-export.service";
import { dataExportQueue } from "./utils/data-export-queue";
import { logger } from "./utils/logger";
import { revenueSyncQueue } from "./utils/revenue-sync-queue";

let workersStarted = false;

/** 註冊所有佇列 processor（冪等，重複呼叫不重複註冊）。 */
export function startWorkers(): void {
  if (workersStarted) return;
  workersStarted = true;

  // 把佇列的最後一次嘗試資訊傳下去，只有最後一次才標 failed。
  dataExportQueue.process(async ({ exportJobId }, { isFinalAttempt }) => {
    await dataExportService.processExportJob(exportJobId, { isFinalAttempt });
  });

  revenueSyncQueue.process((data, attempt) => processRevenueSyncJob(data, revenueService, attempt));

  logger.info("Workers", "佇列 worker 已啟動（data-export / revenue-sync）");
}

/** 僅供測試重設啟動旗標。 */
export function __resetWorkersForTesting(): void {
  workersStarted = false;
}
