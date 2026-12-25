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
jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { processRevenueSyncJob } from "../jobs/sync-subscriptions.job";
import { dataExportService } from "../services/data-export.service";
import { dataExportQueue } from "../utils/data-export-queue";
import { revenueSyncQueue } from "../utils/revenue-sync-queue";
import { __resetWorkersForTesting, startWorkers } from "../workers";

describe("startWorkers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetWorkersForTesting();
  });

  it("registers both queue processors exactly once", () => {
    startWorkers();
    startWorkers();

    expect(dataExportQueue.process).toHaveBeenCalledTimes(1);
    expect(revenueSyncQueue.process).toHaveBeenCalledTimes(1);
    expect(revenueSyncQueue.process).toHaveBeenCalledWith(processRevenueSyncJob);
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
