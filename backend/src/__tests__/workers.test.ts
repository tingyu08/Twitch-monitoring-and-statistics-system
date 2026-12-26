jest.mock("../utils/data-export-queue", () => ({
  dataExportQueue: { process: jest.fn() },
}));
jest.mock("../utils/revenue-sync-queue", () => ({
  revenueSyncQueue: { process: jest.fn() },
}));
jest.mock("../services/data-export.service", () => ({
  dataExportService: { processExportJob: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../jobs/sync-subscriptions.job", () => ({
  processRevenueSyncJob: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../modules/streamer/revenue.service", () => ({
  revenueService: {
    syncSubscriptionSnapshot: jest.fn().mockResolvedValue(undefined),
    prewarmRevenueCache: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { processRevenueSyncJob } from "../jobs/sync-subscriptions.job";
import { revenueService } from "../modules/streamer/revenue.service";
import { dataExportService } from "../services/data-export.service";
import { dataExportQueue } from "../utils/data-export-queue";
import { revenueSyncQueue } from "../utils/revenue-sync-queue";
import { __resetWorkersForTesting, startWorkers } from "../workers";

describe("startWorkers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetWorkersForTesting();
  });

  it("registers both queue processors exactly once", async () => {
    startWorkers();
    startWorkers();

    expect(dataExportQueue.process).toHaveBeenCalledTimes(1);
    expect(revenueSyncQueue.process).toHaveBeenCalledTimes(1);
    // AEQ（#58）：processor 包一層注入 revenueService，不再直接傳函式
    const processor = (revenueSyncQueue.process as jest.Mock).mock.calls[0][0] as (
      data: { streamerId: string },
      attempt: { isFinalAttempt: boolean }
    ) => Promise<void>;
    await processor({ streamerId: "s1" }, { isFinalAttempt: true });
    expect(processRevenueSyncJob).toHaveBeenCalledWith(
      { streamerId: "s1" },
      revenueService,
      { isFinalAttempt: true }
    );
  });

  it("passes isFinalAttempt through to the export service", async () => {
    startWorkers();
    const processor = (dataExportQueue.process as jest.Mock).mock.calls[0][0] as (
      data: { exportJobId: string },
      attempt: { isFinalAttempt: boolean }
    ) => Promise<void>;

    await processor({ exportJobId: "exp-1" }, { isFinalAttempt: true });

    expect(dataExportService.processExportJob).toHaveBeenCalledWith("exp-1", {
      isFinalAttempt: true,
    });
  });
});
