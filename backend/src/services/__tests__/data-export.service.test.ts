import type { ExportJob } from "@prisma/client";

import { scopedTable } from "../../../test-helpers/owner-scope";
import { fake, spyOnPrivate } from "../../../test-helpers/private-access";
jest.mock("../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    viewer: {
      findUnique: jest.fn(),
    },
    exportJob: {
      findFirst: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    privacyAuditLog: {
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    viewerChannelLifetimeStats: {
      findMany: jest.fn(),
    },
    viewerChannelDailyStat: {
      findMany: jest.fn(),
    },
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
    },
    userFollow: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    cheerEvent: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    // 新增匯出模型
    $queryRaw: jest.fn().mockResolvedValue([]),
    streamer: { findUnique: jest.fn().mockResolvedValue(null) },
    channel: { findMany: jest.fn().mockResolvedValue([]) },
    viewerDashboardLayout: { findMany: jest.fn().mockResolvedValue([]) },
    viewerChannelSummary: { findMany: jest.fn().mockResolvedValue([]) },
    deletionRequest: { findUnique: jest.fn().mockResolvedValue(null) },
    dataRetentionLog: { findMany: jest.fn().mockResolvedValue([]) },
    viewerMessageClearMarker: { findMany: jest.fn().mockResolvedValue([]) },
    twitchToken: { findMany: jest.fn().mockResolvedValue([]) },
    streamerSettingTemplate: { findMany: jest.fn().mockResolvedValue([]) },
    subscriptionSnapshot: { findMany: jest.fn().mockResolvedValue([]) },
    video: { findMany: jest.fn().mockResolvedValue([]) },
    clip: { findMany: jest.fn().mockResolvedValue([]) },
    cheerDailyAgg: { findMany: jest.fn().mockResolvedValue([]) },
    streamSession: { findMany: jest.fn().mockResolvedValue([]) },
    viewerChannelMessage: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    extensionHeartbeatDedup: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  },
}));

jest.mock("archiver", () => jest.fn());

// babel-jest compiles `import * as fs from "fs"` into a per-file copy of fs's exports, so a
// jest.spyOn(fs, "createWriteStream") in this file would not reach the service's copy.
// Make createWriteStream a shared pass-through jest.fn instead (fs.promises is a shared
// object, so spying on fs.promises.* keeps working).
jest.mock("fs", () => {
  const actualFs = jest.requireActual("fs");
  return { ...actualFs, createWriteStream: jest.fn(actualFs.createWriteStream) };
});

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// 刷新本體（重算 SQL 與寫入）由 data-export.pg 與 viewer.service 測試驗，
// 這裡只驗匯出有先刷新、失敗不擋匯出
jest.mock("../viewer-summary-refresh.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));

import * as fs from "fs";
import archiver from "archiver";
import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { DataExportService, EXPORT_FILE_MANIFEST } from "../data-export.service";
import { lifetimeStatsAggregator } from "../lifetime-stats-aggregator.service";
import { refreshViewerChannelSummaryForViewer } from "../viewer-summary-refresh.service";

type AggregatedLifetimeStats = Awaited<
  ReturnType<typeof lifetimeStatsAggregator.aggregateStatsWithChannel>
>;

type MockWritable = fs.WriteStream & {
  getContents: () => string;
  emitEvent: (event: string, ...args: unknown[]) => void;
};

function createMockWritable(options?: { writeReturnValues?: boolean[] }): MockWritable {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  const writeReturnValues = options?.writeReturnValues ?? [];
  let writeIndex = 0;

  const stream = {
    write: jest.fn((content: string) => {
      chunks.push(content);
      const value = writeReturnValues[writeIndex];
      writeIndex += 1;
      return value ?? true;
    }),
    end: jest.fn((callback?: () => void) => {
      if (callback) callback();
      return undefined;
    }),
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      emitter.on(event, handler);
      return stream;
    }),
    once: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      emitter.once(event, handler);
      return stream;
    }),
    // events.once(stream, ..., { signal }) 在 abort 時會呼叫 removeListener，
    // mock 少了它會讓 Node 丟 ERR_INVALID_ARG_TYPE。
    removeListener: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      emitter.removeListener(event, handler);
      return stream;
    }),
    off: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      emitter.off(event, handler);
      return stream;
    }),
    destroy: jest.fn(),
    getContents: () => chunks.join(""),
    emitEvent: (event: string, ...args: unknown[]) => {
      emitter.emit(event, ...args);
    },
  } as unknown as MockWritable;

  return stream;
}

describe("DataExportService", () => {
  let service: DataExportService;
  let txMock: { $executeRaw: jest.Mock; exportJob: typeof prisma.exportJob };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    // createExportJob 用 $transaction(callback) + advisory lock 串行化，
    // processExportJob 用 $transaction([...]) 陣列形式；mock 兩種都要真的執行，
    // 否則 createExportJob 回傳 undefined。tx.exportJob 沿用 prisma.exportJob，
    // 既有 findFirst/create 斷言不用改。
    txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      exportJob: prisma.exportJob,
      privacyAuditLog: prisma.privacyAuditLog,
    } as typeof txMock;
    (prisma.$transaction as jest.Mock)
      .mockReset()
      .mockImplementation(async (arg: unknown) =>
        typeof arg === "function"
          ? (arg as (tx: typeof txMock) => Promise<unknown>)(txMock)
          : Promise.all(arg as Promise<unknown>[])
      );
    // createExportJob always runs the stale-job reclaim (exportJob.updateMany) and
    // reads `.count`; default to "nothing reclaimed". Tests that care override with Once.
    (prisma.exportJob.updateMany as jest.Mock).mockImplementation(
      async (arg: { where?: { status?: string } }) => ({
        count: arg?.where?.status === "processing" ? 1 : 0,
      })
    );
    service = new DataExportService();
  });

  describe("createExportJob", () => {
    it("returns failure when viewer does not exist", async () => {
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.createExportJob("viewer-missing");

      expect(result).toEqual({
        success: false,
        message: "找不到觀眾記錄",
      });
      expect(prisma.exportJob.findFirst).not.toHaveBeenCalled();
      expect(prisma.exportJob.create).not.toHaveBeenCalled();
    });

    it("returns existing active job instead of creating a new one", async () => {
      const existingJob = fake<ExportJob>({
        id: "job-existing",
        viewerId: "viewer-1",
        status: "completed",
        downloadPath: "/tmp/exports/existing.zip",
      });

      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "viewer-1" });
      (prisma.exportJob.findFirst as jest.Mock).mockResolvedValueOnce(existingJob);

      const result = await service.createExportJob("viewer-1");

      expect(result).toEqual({
        success: true,
        message: "已有可用的匯出任務",
        job: existingJob,
        queued: false,
      });
      expect(prisma.exportJob.create).not.toHaveBeenCalled();
      // 檢查+建立在 advisory lock 內串行化
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(txMock.$executeRaw.mock.calls[0][0].join("")).toContain("pg_advisory_xact_lock");
    });

    // 查既有任務少了 viewerId 條件，只要有人匯出過，其他人就建不出自己的匯出
    it("creates a new job even when another viewer already has an active one", async () => {
      const createdJob = fake<ExportJob>({
        id: "job-new",
        viewerId: "viewer-1",
        status: "processing",
      });
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "viewer-1" });
      (prisma.exportJob.findFirst as jest.Mock).mockImplementationOnce(
        scopedTable([
          {
            id: "job-others",
            viewerId: "viewer-2",
            status: "processing",
            expiresAt: new Date(Date.now() + 60_000),
          },
        ]).findFirst
      );
      (prisma.exportJob.create as jest.Mock).mockResolvedValueOnce(createdJob);

      const result = await service.createExportJob("viewer-1");

      expect(result).toEqual(expect.objectContaining({ job: createdJob, queued: true }));
    });

    it("expires completed job with missing file and creates a new one", async () => {
      const existingJob = fake<ExportJob>({
        id: "job-missing-file",
        viewerId: "viewer-1",
        status: "completed",
        downloadPath: "/tmp/exports/gone.zip",
      });
      const createdJob = fake<ExportJob>({
        id: "job-new",
        viewerId: "viewer-1",
        status: "processing",
      });
      jest.spyOn(fs.promises, "access").mockRejectedValue(new Error("missing"));
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "viewer-1" });
      (prisma.exportJob.findFirst as jest.Mock).mockResolvedValueOnce(existingJob);
      (prisma.exportJob.create as jest.Mock).mockResolvedValueOnce(createdJob);

      const result = await service.createExportJob("viewer-1");

      expect(prisma.exportJob.update).toHaveBeenCalledWith({
        where: { id: "job-missing-file" },
        data: expect.objectContaining({ status: "expired", downloadPath: null }),
      });
      expect(result).toEqual(expect.objectContaining({ job: createdJob, queued: true }));
    });

    it("creates a new processing job when no reusable job exists", async () => {
      const createdJob = fake<ExportJob>({
        id: "job-new",
        viewerId: "viewer-1",
        status: "processing",
      });

      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "viewer-1" });
      (prisma.exportJob.findFirst as jest.Mock).mockResolvedValueOnce(null);
      (prisma.exportJob.create as jest.Mock).mockResolvedValueOnce(createdJob);

      const result = await service.createExportJob("viewer-1");

      expect(result).toEqual({
        success: true,
        message: "資料匯出任務已建立",
        job: createdJob,
        queued: true,
      });
      expect(prisma.exportJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            viewerId: "viewer-1",
            status: "processing",
            expiresAt: expect.any(Date),
          }),
        })
      );
    });

    it("reclaims stale processing jobs older than 2h before creating a new one", async () => {
      // 重啟後卡住的匯出（memory-adapter 模式下舊 job
      // 列還留在 processing、沒有 worker 會再碰它）。建立前先把逾時的
      // processing job 標成 failed，讓出位置。
      const createdJob = fake<ExportJob>({
        id: "job-new",
        viewerId: "viewer-1",
        status: "processing",
      });

      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "viewer-1" });
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });
      (prisma.exportJob.findFirst as jest.Mock).mockResolvedValueOnce(null);
      (prisma.exportJob.create as jest.Mock).mockResolvedValueOnce(createdJob);

      const result = await service.createExportJob("viewer-1");

      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            viewerId: "viewer-1",
            status: "processing",
            createdAt: expect.objectContaining({ lt: expect.any(Date) }),
          }),
          data: expect.objectContaining({ status: "failed" }),
        })
      );
      expect(result).toEqual({
        success: true,
        message: "資料匯出任務已建立",
        job: createdJob,
        queued: true,
      });
    });

    it("initializes export directory only once per service instance", async () => {
      const accessSpy = jest
        .spyOn(fs.promises, "access")
        .mockRejectedValueOnce(new Error("missing dir"));
      const mkdirSpy = jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({ id: "viewer-1" });
      (prisma.exportJob.findFirst as jest.Mock).mockResolvedValue({
        id: "job-existing",
        viewerId: "viewer-1",
        status: "processing",
      });

      await service.createExportJob("viewer-1");
      await service.createExportJob("viewer-1");

      expect(accessSpy).toHaveBeenCalledTimes(1);
      expect(mkdirSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("processExportJob", () => {
    it("returns early and logs when job cannot be found", async () => {
      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValueOnce(null);

      await service.processExportJob("job-missing");

      expect(logger.warn).toHaveBeenCalledWith("DataExport", "Job not found: job-missing");
      expect(prisma.exportJob.update).not.toHaveBeenCalled();
      expect(prisma.exportJob.updateMany).not.toHaveBeenCalled();
    });

    // failed 也是終態（入列失敗標 failed 後佇列其實已收下、或
    // 排隊逾時被回收），不得再產生含個資的 ZIP。generateExport 先
    // spy 成成功，否則拿掉早退也會因別的錯誤轉紅、鎖不到早退本身。
    it("returns early for completed, expired and failed jobs", async () => {
      (prisma.exportJob.findUnique as jest.Mock)
        .mockResolvedValueOnce({ id: "job-1", status: "completed" })
        .mockResolvedValueOnce({ id: "job-2", status: "expired" })
        .mockResolvedValueOnce({ id: "job-3", status: "failed" });
      const generateSpy = spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockResolvedValue("/tmp/should-not-exist.zip");

      await service.processExportJob("job-1");
      await service.processExportJob("job-2");
      await service.processExportJob("job-3");

      expect(generateSpy).not.toHaveBeenCalled();
      expect(prisma.exportJob.update).not.toHaveBeenCalled();
      expect(prisma.exportJob.updateMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.privacyAuditLog.create).not.toHaveBeenCalled();
    });

    it("marks job completed and writes audit log on successful export", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValueOnce(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockResolvedValueOnce("./exports/viewer-data-export-viewer-1.zip");

      await service.processExportJob("job-1");

      // 完成更新與 audit log 在同一個 batch transaction 裡；
      // 兩個操作在組 array 時就會被呼叫（mock 回 undefined），$transaction
      // 收到 [undefined, undefined]，await 它即可。
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: {
          status: "completed",
          downloadPath: "./exports/viewer-data-export-viewer-1.zip",
          errorMessage: null,
        },
      });
      expect(prisma.privacyAuditLog.create).toHaveBeenCalledWith({
        data: {
          viewerId: "viewer-1",
          action: "data_exported",
          details: JSON.stringify({
            jobId: "job-1",
            expiresAt: job.expiresAt!.toISOString(),
          }),
        },
      });
    });

    it("marks job failed and rethrows errors from export generation", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);

      const standardError = new Error("zip failed");
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockRejectedValueOnce(standardError);

      await expect(service.processExportJob("job-1")).rejects.toThrow("zip failed");

      // 標 failed 時同時把 downloadPath 寫回 null，避免 row
      // 指向已刪除的檔案（這裡 generateExport 失敗，downloadPath 本來就是
      // undefined，仍寫 null 保持語意一致）。
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: {
          status: "failed",
          downloadPath: null,
          // 只存固定使用者訊息，不回原始錯誤。
          errorMessage: "匯出失敗，請稍後重新匯出",
        },
      });
    });

    it("stores the fixed user message for non-Error throw values", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockRejectedValueOnce("boom");

      await expect(service.processExportJob("job-1")).rejects.toBe("boom");

      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: {
          status: "failed",
          downloadPath: null,
          // 只存固定使用者訊息，不回原始錯誤。
          errorMessage: "匯出失敗，請稍後重新匯出",
        },
      });
    });

    // 佇列會重試，非最後一次嘗試不可標 failed。
    it("keeps the job processing on a non-final attempt and only records the retry message", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockRejectedValueOnce(new Error("ENOSPC: /srv/exports/secret-path"));

      await expect(service.processExportJob("job-1", { isFinalAttempt: false })).rejects.toThrow(
        "ENOSPC"
      );

      expect(prisma.exportJob.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: {
          downloadPath: null,
          errorMessage: "匯出暫時失敗，系統將自動重試",
        },
      });
      const updateData = (prisma.exportJob.updateMany as jest.Mock).mock.calls[0][0].data;
      expect(updateData).not.toHaveProperty("status");
    });

    it("never persists the raw error message and logs it instead", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });
      const rawError = new Error("connect ECONNREFUSED db.internal:5432");

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockRejectedValueOnce(rawError);

      await expect(service.processExportJob("job-1", { isFinalAttempt: true })).rejects.toBe(
        rawError
      );

      // 標 failed 寫的是 updateMany，查 update 的 calls 恆空、假綠
      expect(prisma.exportJob.updateMany).toHaveBeenCalledTimes(1);
      const persisted = JSON.stringify([
        ...(prisma.exportJob.update as jest.Mock).mock.calls,
        ...(prisma.exportJob.updateMany as jest.Mock).mock.calls,
      ]);
      expect(persisted).not.toContain("ECONNREFUSED");
      expect(persisted).not.toContain("db.internal");
      expect(logger.error).toHaveBeenCalledWith(
        "DataExport",
        expect.stringContaining("job-1"),
        rawError
      );
    });

    it("unlinks the generated ZIP and marks failed when completing the job fails with a non-P2025 error", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });
      const zipPath = "./exports/viewer-data-export-viewer-1.zip";

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockResolvedValueOnce(zipPath);
      // unlinkBestEffort only unlinks when the file exists (pathExists -> fs.promises.access).
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);
      // 缺口 (b)：完成更新失敗（非 P2025，例如 DB 斷線）時，
      // downloadPath 沒寫進 row，ZIP 會變孤兒；catch 必須先清檔再標 failed。
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("db down"));

      await expect(service.processExportJob("job-1")).rejects.toThrow("db down");

      expect(unlinkSpy).toHaveBeenCalledWith(zipPath);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: {
          status: "failed",
          downloadPath: null,
          // 只存固定使用者訊息，不回原始錯誤。
          errorMessage: "匯出失敗，請稍後重新匯出",
        },
      });
    });

    it("rethrows the original error when marking failed also fails", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });
      const zipPath = "./exports/viewer-data-export-viewer-1.zip";

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockResolvedValueOnce(zipPath);
      // unlinkBestEffort only unlinks when the file exists (pathExists -> fs.promises.access).
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("db down"));
      // 第一次呼叫是組 batch transaction array 時的 update（mock 回 resolve，
      // 否則 array 裡會出現一個沒人處理的 rejected promise）；第二次才是
      // catch 裡標 failed 的 update，讓它失敗，驗證原始錯誤仍被丟出。
      // Once-chain instead of a persistent mockImplementation: Jest 30's restoreAllMocks no
      // longer resets plain jest.fn() implementations, so it leaked into the next test.
      (prisma.exportJob.updateMany as jest.Mock).mockRejectedValueOnce(new Error("also down"));

      await expect(service.processExportJob("job-1")).rejects.toThrow("db down");

      expect(unlinkSpy).toHaveBeenCalledWith(zipPath);
      expect(logger.error).toHaveBeenCalledWith(
        "DataExport",
        expect.stringContaining("標示失敗時又失敗"),
        expect.any(Error)
      );
    });

    it("unlinks the generated ZIP and returns when the job row was deleted mid-generation (P2025)", async () => {
      const job = fake<ExportJob>({
        id: "job-1",
        viewerId: "viewer-1",
        status: "processing",
        expiresAt: new Date("2026-02-26T00:00:00.000Z"),
      });
      const zipPath = "./exports/viewer-data-export-viewer-1.zip";

      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValue(job);
      spyOnPrivate<DataExportService["generateExport"]>(
        service,
        "generateExport"
      ).mockResolvedValueOnce(zipPath);
      // unlinkBestEffort only unlinks when the file exists (pathExists -> fs.promises.access).
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);
      const p2025 = Object.assign(new Error("Record to update not found."), { code: "P2025" });
      // 完成更新與 audit log 在同一個 batch transaction 裡，
      // P2025 現在是從 $transaction 丟出來；組 array 時 update 與 audit create
      // 各被呼叫一次（mock），標 failed 不會再被嘗試。
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce(p2025);

      // 列在產生期間被刪（例如帳號刪除），完成更新丟 P2025；
      // 剛產生的 ZIP 是孤兒，必須清掉，且不應再嘗試標示 failed、不應丟錯。
      await service.processExportJob("job-1");

      expect(unlinkSpy).toHaveBeenCalledWith(zipPath);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.exportJob.update).not.toHaveBeenCalled();
      // 標 failed 走 updateMany，只查 update 鎖不到誤標
      expect(prisma.exportJob.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("cleanupExpiredExports", () => {
    it("returns 0 when there are no expired completed exports", async () => {
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([]);
      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce([]);

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 0, failed: 0 });
      expect(prisma.exportJob.updateMany).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    });

    it("cleans existing files, handles missing/delete failures, and expires all jobs", async () => {
      const expiredJobs = fake<ExportJob[]>([
        { id: "job-a", downloadPath: "/tmp/a.zip" },
        { id: "job-b", downloadPath: "/tmp/b.zip" },
        { id: "job-c", downloadPath: "/tmp/c.zip" },
      ]);

      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce(expiredJobs);
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 3 });
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([]);

      // 直接 unlink，ENOENT 算不存在、EACCES 計 failed
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockImplementation(async (targetPath) => {
        if (targetPath === "/tmp/b.zip") {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        if (targetPath === "/tmp/c.zip") {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
      });

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 1, failed: 1 });
      expect(unlinkSpy).toHaveBeenCalledTimes(3);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["job-a", "job-b", "job-c"] } },
        data: {
          downloadPath: null,
          status: "expired",
        },
      });
      // 彙總 log 只記 errno，不記路徑
      expect(logger.error).toHaveBeenCalledWith(
        "DataExport",
        expect.stringContaining("清理匯出檔案失敗 1 筆（errorCode：EACCES×1）")
      );
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain("/tmp/c.zip");
      expect(logger.info).toHaveBeenCalledWith("DataExport", "已清理 1 個過期的匯出檔案");
    });

    // 少了到期條件，每晚清理會把還在有效期內的匯出檔全部刪掉
    it("keeps exports that have not expired yet", async () => {
      (prisma.exportJob.findMany as jest.Mock).mockImplementationOnce(
        scopedTable([
          {
            id: "job-expired",
            downloadPath: "/tmp/expired.zip",
            expiresAt: new Date(Date.now() - 60_000),
          },
          {
            id: "job-valid",
            downloadPath: "/tmp/valid.zip",
            expiresAt: new Date(Date.now() + 60_000),
          },
        ]).findMany
      );
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([]);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 1, failed: 0 });
      expect(unlinkSpy.mock.calls).toEqual([["/tmp/expired.zip"]]);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ["job-expired"] } } })
      );
    });

    it("cleans expired exports regardless of status", async () => {
      // cleanup 不再只看 completed——歷史上 failed 卻仍有
      // downloadPath 的 row 也要能被清掉。
      const expiredJobs = fake<ExportJob[]>([
        { id: "job-failed", status: "failed", downloadPath: "/tmp/f.zip" },
      ]);

      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce(expiredJobs);
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([]);
      jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 1, failed: 0 });
      expect(unlinkSpy).toHaveBeenCalledWith("/tmp/f.zip");
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["job-failed"] } },
        data: {
          downloadPath: null,
          status: "expired",
        },
      });
    });

    it("sweeps orphan export zips older than expiry and ignores fresh ones", async () => {
      // 目錄掃描是後備——DB 裡沒有對應 row 的孤兒 ZIP
      //（例如 process 在 processing 期間被 kill）也要被清掉；只清超過
      //「有效期 + 1 小時」的，不碰新檔案與非匯出檔。
      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce([]);
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([
        "viewer-data-export-abcd1234-2026-01-01T00-00-00-000Z.zip",
        "viewer-data-export-abcd1234-2026-12-11T04-00-00-000Z.zip",
        "random.txt",
        "viewer-data-export-abcd1234-2026-01-01T00-00-00-000Z",
      ]);
      const nowMs = Date.now();
      jest.spyOn(fs.promises, "stat").mockImplementation(async (targetPath) => {
        const fileName = String(targetPath).split("/").pop() ?? "";
        const mtimeMs = fileName.includes("2026-01-01")
          ? nowMs - 26 * 60 * 60 * 1000
          : nowMs - 60 * 60 * 1000;
        // 無 .zip 的同名項目視為暫存目錄；這裡回報非目錄，
        // 只驗證 ZIP 掃描本身（暫存目錄掃描另有測試）。
        return fake<fs.Stats>({ mtimeMs, isDirectory: () => false });
      });
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 1, failed: 0 });
      expect(unlinkSpy).toHaveBeenCalledTimes(1);
      expect(unlinkSpy).toHaveBeenCalledWith(
        expect.stringContaining("viewer-data-export-abcd1234-2026-01-01")
      );
      expect(prisma.exportJob.updateMany).not.toHaveBeenCalled();
    });

    it("sweeps stale export temp directories (killed mid-export) but keeps fresh ones", async () => {
      // 匯出中途被 kill 留下含個資明文的暫存目錄，mtime 超過
      // STALE_PROCESSING_JOB_TTL_MS（2h）就遞迴刪除；ZIP 與非匯出項目不碰。
      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce([]);
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([
        "viewer-data-export-abcd1234-job-old-2026-12-11T00-00-00-000Z",
        "viewer-data-export-abcd1234-job-new-2026-12-11T05-00-00-000Z",
        "viewer-data-export-abcd1234-2026-12-11T05-00-00-000Z.zip",
        "other-dir",
      ]);
      const nowMs = Date.now();
      jest.spyOn(fs.promises, "stat").mockImplementation(async (targetPath) => {
        const name = String(targetPath);
        const mtimeMs = name.includes("job-old") ? nowMs - 3 * 60 * 60 * 1000 : nowMs - 60 * 1000;
        return fake<fs.Stats>({ mtimeMs, isDirectory: () => !name.endsWith(".zip") });
      });
      jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);
      const rmSpy = jest.spyOn(fs.promises, "rm").mockResolvedValue(undefined);

      const result = await service.cleanupExpiredExports();

      expect(result).toEqual({ cleaned: 1, failed: 0 });
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledWith(expect.stringContaining("job-old"), {
        recursive: true,
        force: true,
      });
    });

    it("sweepStaleExportTempDirs tolerates a missing export directory", async () => {
      const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      jest.spyOn(fs.promises, "readdir").mockRejectedValue(enoent);

      await expect(service.sweepStaleExportTempDirs()).resolves.toBe(0);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("removeExportTempDirsForJobs only removes directories of the given job ids", async () => {
      // 帳號刪除時依 jobId 精確刪掉暫存目錄，不誤刪他人（viewerId
      // 前 8 碼相同）的目錄，也不碰 ZIP。
      (jest.spyOn(fs.promises, "readdir") as jest.Mock).mockResolvedValue([
        "viewer-data-export-abcd1234-job-1-2026-12-11T05-00-00-000Z",
        "viewer-data-export-abcd1234-job-2-2026-12-11T05-00-00-000Z",
        "viewer-data-export-abcd1234-job-1-2026-12-11T05-00-00-000Z.zip",
      ]);
      jest
        .spyOn(fs.promises, "stat")
        .mockResolvedValue(fake<fs.Stats>({ mtimeMs: Date.now(), isDirectory: () => true }));
      const rmSpy = jest.spyOn(fs.promises, "rm").mockResolvedValue(undefined);

      const removed = await service.removeExportTempDirsForJobs(["job-1"]);

      expect(removed).toBe(1);
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledWith(
        expect.stringContaining("viewer-data-export-abcd1234-job-1-2026"),
        { recursive: true, force: true }
      );
    });
  });

  describe("export generation internals", () => {
    it("writes profile only when privacy consent is absent", async () => {
      const writeFileSpy = jest.spyOn(fs.promises, "writeFile").mockResolvedValue(undefined);

      await service["generateJsonFiles"]("/tmp/export", {
        viewer: fake({
          id: "viewer-1",
          twitchUserId: "tw-1",
          displayName: "Viewer One",
          createdAt: new Date("2026-02-20T00:00:00.000Z"),
          updatedAt: new Date("2026-02-21T00:00:00.000Z"),
          privacyConsent: null,
        }),
      });

      expect(writeFileSpy).toHaveBeenCalledTimes(1);
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining("profile.json"),
        expect.stringContaining('"twitchUserId": "tw-1"')
      );
    });

    it("writes profile and privacy settings when privacy consent exists", async () => {
      const writeFileSpy = jest.spyOn(fs.promises, "writeFile").mockResolvedValue(undefined);

      await service["generateJsonFiles"]("/tmp/export", {
        viewer: fake({
          id: "viewer-1",
          twitchUserId: "tw-1",
          displayName: "Viewer One",
          createdAt: new Date("2026-02-20T00:00:00.000Z"),
          updatedAt: new Date("2026-02-21T00:00:00.000Z"),
          privacyConsent: {
            consentVersion: "v1",
            consentGivenAt: new Date("2026-02-20T00:00:00.000Z"),
            collectDailyWatchTime: true,
            collectWatchTimeDistribution: true,
            collectMonthlyAggregates: true,
            collectChatMessages: true,
            collectInteractions: true,
            collectInteractionFrequency: true,
            collectBadgeProgress: true,
            collectFootprintData: true,
            collectRankings: true,
            collectRadarAnalysis: true,
            updatedAt: new Date("2026-02-21T00:00:00.000Z"),
          },
        }),
      });

      expect(writeFileSpy).toHaveBeenCalledTimes(2);
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining("privacy-settings.json"),
        expect.stringContaining('"consentVersion": "v1"')
      );
    });

    it("writes lifetime stats as empty JSON array when no rows exist", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-empty-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      (prisma.viewerChannelLifetimeStats.findMany as jest.Mock).mockResolvedValueOnce([]);

      await service["generateLifetimeStatsJson"](exportDir, "viewer-1");

      expect(prisma.viewerChannelLifetimeStats.findMany).toHaveBeenCalledTimes(1);
      const json = await fs.promises.readFile(
        path.join(exportDir, "json", "lifetime-stats.json"),
        "utf8"
      );
      expect(json).toContain("[\n");
      expect(json).toContain("\n]\n");

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    it("writes lifetime stats across paged batches and uses cursor", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-life-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });

      const firstBatch = Array.from({ length: 200 }, (_, index) => ({
        id: `life-${index + 1}`,
        channel: { channelName: `ch-${index + 1}` },
        totalWatchTimeMinutes: 10,
        totalSessions: 1,
        totalMessages: 2,
        totalChatMessages: 3,
        totalSubscriptions: 0,
        totalCheers: 0,
        totalBits: 0,
        trackingDays: 1,
        longestStreakDays: 1,
        firstWatchedAt: new Date("2026-02-20T00:00:00.000Z"),
        lastWatchedAt: new Date("2026-02-20T01:00:00.000Z"),
      }));

      // 只看分頁；重新彙總另有測試，回 null 就匯出原列
      jest.spyOn(lifetimeStatsAggregator, "aggregateStatsWithChannel").mockResolvedValue(null);
      (prisma.viewerChannelLifetimeStats.findMany as jest.Mock)
        .mockResolvedValueOnce(firstBatch)
        .mockResolvedValueOnce([
          {
            id: "life-201",
            channel: null,
            totalWatchTimeMinutes: 5,
            totalSessions: 1,
            totalMessages: 1,
            totalChatMessages: 1,
            totalSubscriptions: 0,
            totalCheers: 0,
            totalBits: 0,
            trackingDays: 1,
            longestStreakDays: 1,
            firstWatchedAt: new Date("2026-02-21T00:00:00.000Z"),
            lastWatchedAt: new Date("2026-02-21T01:00:00.000Z"),
          },
        ]);

      await service["generateLifetimeStatsJson"](exportDir, "viewer-1");

      expect(prisma.viewerChannelLifetimeStats.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.viewerChannelLifetimeStats.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ where: expect.objectContaining({ id: { gt: "life-200" } }) })
      );
      const json = await fs.promises.readFile(
        path.join(exportDir, "json", "lifetime-stats.json"),
        "utf8"
      );
      expect(json).toContain('"channelName": "ch-1"');
      expect(json).toContain('"totalWatchTimeMinutes": 5');

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    // 心跳只累加總量，平均與天數停在上次彙總：每一列都必須重新彙總再
    // 寫，否則同一列總時數 180 分鐘、日平均卻是 5 分鐘。欄位都有值的列
    // 也可能過期，不可只挑天數為 0 或月份為空值的列。
    it("re-aggregates every lifetime row before writing it", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-life-fresh-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      const storedRows = [
        {
          id: "life-1",
          channelId: "ch-first-day",
          channel: { channelName: "first-day" },
          totalWatchTimeMinutes: 42,
          avgSessionMinutes: 0,
          trackingDays: 0,
          mostActiveMonth: null,
        },
        {
          id: "life-2",
          channelId: "ch-outdated",
          channel: { channelName: "outdated" },
          totalWatchTimeMinutes: 180,
          avgSessionMinutes: 5,
          trackingDays: 1,
          mostActiveMonth: "2026-02",
        },
      ];
      (prisma.viewerChannelLifetimeStats.findMany as jest.Mock).mockResolvedValueOnce(storedRows);
      const aggregateSpy = jest
        .spyOn(lifetimeStatsAggregator, "aggregateStatsWithChannel")
        .mockImplementation(async (_viewerId, channelId) => {
          const stored = storedRows.find((row) => row.channelId === channelId)!;
          return fake<AggregatedLifetimeStats>({
            ...stored,
            avgSessionMinutes: stored.totalWatchTimeMinutes,
            trackingDays: 1,
            mostActiveMonth: "2026-02",
          });
        });

      await service["generateLifetimeStatsJson"](exportDir, "viewer-1");

      expect(aggregateSpy.mock.calls).toEqual([
        ["viewer-1", "ch-first-day"],
        ["viewer-1", "ch-outdated"],
      ]);
      const rows = JSON.parse(
        await fs.promises.readFile(path.join(exportDir, "json", "lifetime-stats.json"), "utf8")
      ) as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({
          channelName: "first-day",
          totalWatchTimeMinutes: 42,
          avgSessionMinutes: 42,
          trackingDays: 1,
          mostActiveMonth: "2026-02",
        }),
        expect.objectContaining({
          channelName: "outdated",
          totalWatchTimeMinutes: 180,
          avgSessionMinutes: 180,
        }),
      ]);
      expect(logger.warn).not.toHaveBeenCalled();

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    // 重新彙總是盡力而為：單一頻道彙總失敗或列已被並行刪除時匯出現值，
    // 不讓整份個資匯出失敗。
    it.each<{ name: string; aggregate: () => Promise<null>; warnings: number }>([
      {
        name: "aggregation fails",
        aggregate: () => Promise.reject(new Error("lock timeout")),
        warnings: 1,
      },
      {
        name: "the row is gone after aggregation",
        aggregate: () => Promise.resolve(null),
        warnings: 0,
      },
    ])("exports the stored lifetime row when $name", async ({ aggregate, warnings }) => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-life-keep-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      (prisma.viewerChannelLifetimeStats.findMany as jest.Mock).mockResolvedValueOnce([
        {
          id: "life-1",
          channelId: "ch-first-day",
          channel: { channelName: "first-day" },
          totalWatchTimeMinutes: 42,
          trackingDays: 0,
          mostActiveMonth: null,
        },
      ]);
      jest
        .spyOn(lifetimeStatsAggregator, "aggregateStatsWithChannel")
        .mockImplementation(aggregate);

      await service["generateLifetimeStatsJson"](exportDir, "viewer-1");

      const rows = JSON.parse(
        await fs.promises.readFile(path.join(exportDir, "json", "lifetime-stats.json"), "utf8")
      ) as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({ channelName: "first-day", totalWatchTimeMinutes: 42 }),
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(warnings);

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    // 同一份匯出的其他檔案都以 Twitch 帳號標頻道，贊助紀錄寫顯示名稱
    // 會讓同一個頻道在兩個檔案對不起來
    it("labels cheer events with the channel login, not the display name", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-cheer-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      const cheeredAt = new Date("2026-02-20T12:00:00.000Z");
      (prisma.cheerEvent.findMany as jest.Mock).mockResolvedValueOnce([
        {
          bits: 100,
          userName: "viewer_login",
          isAnonymous: false,
          cheeredAt,
          streamer: { displayName: "示範頻道", channels: [{ channelName: "demo_login" }] },
        },
      ]);

      await service["generateCheerEventsJson"](exportDir, "tw-1");

      const rows = JSON.parse(
        await fs.promises.readFile(path.join(exportDir, "json", "cheer-events.json"), "utf8")
      ) as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          channelName: "demo_login",
          userName: "viewer_login",
          bits: 100,
          message: null,
          isAnonymous: false,
          cheeredAt: cheeredAt.toISOString(),
        },
      ]);
      // mock 不理會 select：漏選頻道時真資料永遠拿不到帳號
      expect(prisma.cheerEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            streamer: { select: { channels: { select: { channelName: true }, take: 1 } } },
          }),
        })
      );

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    // 首次觀看當天摘要表還沒有這個頻道，刷新後才有：漏刷新、或讀完
    // 才刷新，匯出都會缺這一列。
    it("refreshes channel summaries before reading them", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-summary-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      const lastWatched = "2026-02-20T12:00:00.000Z";
      let storedRows: Array<Record<string, unknown>> = [];
      (refreshViewerChannelSummaryForViewer as jest.Mock).mockImplementationOnce(async () => {
        storedRows = [{ channelName: "first-day", totalWatchMin: 42, lastWatched }];
      });
      (prisma.viewerChannelSummary.findMany as jest.Mock).mockImplementationOnce(
        async () => storedRows
      );

      await service["generateChannelSummariesJson"](exportDir, "viewer-1");

      expect(refreshViewerChannelSummaryForViewer).toHaveBeenCalledWith("viewer-1");
      const rows = JSON.parse(
        await fs.promises.readFile(path.join(exportDir, "json", "channel-summaries.json"), "utf8")
      ) as Array<Record<string, unknown>>;
      expect(rows).toEqual([{ channelName: "first-day", totalWatchMin: 42, lastWatched }]);
      expect(logger.warn).not.toHaveBeenCalled();

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    // 刷新是盡力而為：失敗時匯出現值，不讓整份個資匯出失敗。
    it("exports the stored channel summaries when the refresh fails", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-summary-keep-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      (refreshViewerChannelSummaryForViewer as jest.Mock).mockRejectedValueOnce(
        new Error("lock timeout")
      );
      (prisma.viewerChannelSummary.findMany as jest.Mock).mockResolvedValueOnce([
        { channelName: "stored", totalWatchMin: 7 },
      ]);

      await service["generateChannelSummariesJson"](exportDir, "viewer-1");

      const rows = JSON.parse(
        await fs.promises.readFile(path.join(exportDir, "json", "channel-summaries.json"), "utf8")
      ) as Array<Record<string, unknown>>;
      expect(rows).toEqual([{ channelName: "stored", totalWatchMin: 7 }]);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    it("handles write backpressure by waiting for drain", async () => {
      const drainingStream = createMockWritable({ writeReturnValues: [false] });
      const linePromise = service["writeLine"](drainingStream, "line");
      setImmediate(() => drainingStream.emitEvent("drain"));

      await expect(linePromise).resolves.toBeUndefined();
      expect(drainingStream.write).toHaveBeenCalledWith("line");
    });

    it("writes daily stats JSON/CSV with cursor and empty-channel branches", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-daily-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      await fs.promises.mkdir(path.join(exportDir, "csv"), { recursive: true });

      (prisma.viewerChannelDailyStat.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            id: "daily-1",
            date: new Date("2026-02-22T00:00:00.000Z"),
            channel: null,
            watchSeconds: 125,
            measuredWatchSeconds: 100,
            estimatedWatchSeconds: 125,
            messageCount: 4,
            emoteCount: 1,
          },
        ])
        .mockResolvedValueOnce([]);

      await service["generateDailyStatsFiles"](exportDir, "viewer-1");

      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ where: expect.objectContaining({ id: { gt: "daily-1" } }) })
      );
      const csv = await fs.promises.readFile(
        path.join(exportDir, "csv", "watch-time-daily.csv"),
        "utf8"
      );
      const json = await fs.promises.readFile(
        path.join(exportDir, "json", "watch-time-stats.json"),
        "utf8"
      );
      expect(csv).toContain("\ufeff日期,頻道,觀看秒數,觀看分鐘,留言數,表情數,實測秒數,推估秒數");
      expect(csv).toContain("2026-02-22,,125,2,4,1,100,125");
      expect(json).toContain('"watchSeconds": 125');
      expect(json).toContain('"measuredWatchSeconds": 100');
      expect(json).toContain('"estimatedWatchSeconds": 125');

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    it("writes message aggregates JSON/CSV and defaults null bits to 0", async () => {
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-msg-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      await fs.promises.mkdir(path.join(exportDir, "csv"), { recursive: true });

      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            id: "msg-1",
            channelId: "ch-1",
            date: new Date("2026-02-23T00:00:00.000Z"),
            channel: null,
            totalMessages: 6,
            chatMessages: 5,
            subscriptions: 0,
            cheers: 1,
            giftSubs: 0,
            raids: 0,
            totalBits: null,
          },
        ])
        .mockResolvedValueOnce([]);

      await service["generateMessageAggFiles"](exportDir, "viewer-1");

      expect(prisma.viewerChannelMessageDailyAgg.findMany).toHaveBeenCalledTimes(2);
      // 改用 keyset 分頁，不再依賴會被 replace 換掉的 id
      // 排序/游標為 (channelId, date)，對齊唯一索引 (viewerId, channelId, date)
      const findMany = prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock;
      expect(findMany.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          where: { viewerId: "viewer-1" },
          orderBy: [{ channelId: "asc" }, { date: "asc" }],
        })
      );
      expect(findMany.mock.calls[0][0]).not.toHaveProperty("cursor");
      const secondArgs = findMany.mock.calls[1][0];
      expect(secondArgs).not.toHaveProperty("cursor");
      expect(secondArgs).not.toHaveProperty("skip");
      expect(secondArgs.where).toEqual({
        viewerId: "viewer-1",
        OR: [
          { channelId: { gt: "ch-1" } },
          { channelId: "ch-1", date: { gt: new Date("2026-02-23T00:00:00.000Z") } },
        ],
      });
      const csv = await fs.promises.readFile(
        path.join(exportDir, "csv", "messages-daily.csv"),
        "utf8"
      );
      const json = await fs.promises.readFile(
        path.join(exportDir, "json", "message-stats.json"),
        "utf8"
      );
      expect(csv).toContain(",6,5,0,1,0,0,0\n");
      expect(json).toContain('"totalBits": null');

      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    it("generates export archive and removes temp directory on success", async () => {
      const mkdirSpy = jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      const rmSpy = jest.spyOn(fs.promises, "rm").mockResolvedValue(undefined);

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: "viewer-12345678",
        twitchUserId: "tw-1",
        displayName: "Viewer One",
        createdAt: new Date("2026-02-20T00:00:00.000Z"),
        updatedAt: new Date("2026-02-21T00:00:00.000Z"),
        privacyConsent: null,
      });

      const jsonSpy = spyOnPrivate<DataExportService["generateJsonFiles"]>(
        service,
        "generateJsonFiles"
      ).mockResolvedValue(undefined);
      const auditSpy = spyOnPrivate<DataExportService["generateAuditLogJson"]>(
        service,
        "generateAuditLogJson"
      ).mockResolvedValue(undefined);
      const lifetimeSpy = spyOnPrivate<DataExportService["generateLifetimeStatsJson"]>(
        service,
        "generateLifetimeStatsJson"
      ).mockResolvedValue(undefined);
      const followsSpy = spyOnPrivate<DataExportService["generateFollowsJson"]>(
        service,
        "generateFollowsJson"
      ).mockResolvedValue(undefined);
      spyOnPrivate<DataExportService["generateCheerEventsJson"]>(
        service,
        "generateCheerEventsJson"
      ).mockResolvedValue(undefined);
      const dailySpy = spyOnPrivate<DataExportService["generateDailyStatsFiles"]>(
        service,
        "generateDailyStatsFiles"
      ).mockResolvedValue(undefined);
      const messageSpy = spyOnPrivate<DataExportService["generateMessageAggFiles"]>(
        service,
        "generateMessageAggFiles"
      ).mockResolvedValue(undefined);
      const layoutsSpy = spyOnPrivate<DataExportService["generateDashboardLayoutsJson"]>(
        service,
        "generateDashboardLayoutsJson"
      ).mockResolvedValue(undefined);
      const summariesSpy = spyOnPrivate<DataExportService["generateChannelSummariesJson"]>(
        service,
        "generateChannelSummariesJson"
      ).mockResolvedValue(undefined);
      const accountSpy = spyOnPrivate<DataExportService["generateAccountRecordsJson"]>(
        service,
        "generateAccountRecordsJson"
      ).mockResolvedValue(undefined);
      const streamerSpy = spyOnPrivate<DataExportService["generateStreamerJson"]>(
        service,
        "generateStreamerJson"
      ).mockResolvedValue(undefined);
      const sessionsSpy = spyOnPrivate<DataExportService["generateStreamSessionsJson"]>(
        service,
        "generateStreamSessionsJson"
      ).mockResolvedValue(undefined);
      const eventsSpy = spyOnPrivate<DataExportService["generateMessageEventsJson"]>(
        service,
        "generateMessageEventsJson"
      ).mockResolvedValue(undefined);
      const heartbeatsSpy = spyOnPrivate<DataExportService["generateExtensionHeartbeatsJson"]>(
        service,
        "generateExtensionHeartbeatsJson"
      ).mockResolvedValue(undefined);
      const readmeSpy = spyOnPrivate<DataExportService["generateReadme"]>(
        service,
        "generateReadme"
      ).mockResolvedValue(undefined);
      const zipSpy = spyOnPrivate<DataExportService["createZipArchive"]>(
        service,
        "createZipArchive"
      ).mockResolvedValue(undefined);

      const zipPath = await service["generateExport"]("viewer-12345678", "job-1");

      expect(mkdirSpy).toHaveBeenCalledTimes(3);
      expect(jsonSpy).toHaveBeenCalledTimes(1);
      expect(auditSpy).toHaveBeenCalledTimes(1);
      expect(lifetimeSpy).toHaveBeenCalledTimes(1);
      expect(followsSpy).toHaveBeenCalledTimes(1);
      expect(dailySpy).toHaveBeenCalledTimes(1);
      expect(messageSpy).toHaveBeenCalledTimes(1);
      expect(layoutsSpy).toHaveBeenCalledTimes(1);
      expect(summariesSpy).toHaveBeenCalledTimes(1);
      expect(accountSpy).toHaveBeenCalledTimes(1);
      expect(streamerSpy).toHaveBeenCalledTimes(1);
      expect(sessionsSpy).toHaveBeenCalledTimes(1);
      expect(eventsSpy).toHaveBeenCalledTimes(1);
      expect(heartbeatsSpy).toHaveBeenCalledTimes(1);
      expect(readmeSpy).toHaveBeenCalledTimes(1);
      expect(zipSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(zipPath).toContain("viewer-data-export-viewer-1");
      // 名稱帶 jobId，帳號刪除時才能精確清暫存目錄
      expect(zipPath).toContain("-job-1-");
      expect(zipPath).toMatch(/\.zip$/);
    });

    it("cleans temp directory and rethrows when export generation fails and temp exists", async () => {
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      const rmSpy = jest.spyOn(fs.promises, "rm").mockResolvedValue(undefined);
      const accessSpy = jest.spyOn(fs.promises, "access").mockResolvedValue(undefined);
      const unlinkSpy = jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined);

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      await expect(service["generateExport"]("viewer-12345678", "job-1")).rejects.toThrow(
        "找不到觀眾記錄"
      );

      expect(accessSpy).toHaveBeenCalled();
      expect(rmSpy).toHaveBeenCalledTimes(1);
      // zipPath 不在 exportDir 底下，半成品 ZIP 也要清掉。
      expect(unlinkSpy).toHaveBeenCalledTimes(1);
      expect(unlinkSpy).toHaveBeenCalledWith(
        expect.stringContaining("viewer-data-export-viewer-1")
      );
      expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.zip$/));
    });

    it("rethrows export failure without cleanup when temp directory does not exist", async () => {
      jest.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
      const rmSpy = jest.spyOn(fs.promises, "rm").mockResolvedValue(undefined);
      jest.spyOn(fs.promises, "access").mockRejectedValue(new Error("ENOENT"));

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      await expect(service["generateExport"]("viewer-12345678", "job-1")).rejects.toThrow(
        "找不到觀眾記錄"
      );

      expect(rmSpy).not.toHaveBeenCalled();
    });

    it("rejects createZipArchive on archive error event", async () => {
      const mockStream = createMockWritable();
      (fs.createWriteStream as unknown as jest.Mock).mockReturnValueOnce(mockStream);

      let errorHandler: ((error: Error) => void) | null = null;
      const archive = {
        on: jest.fn(),
        pipe: jest.fn(),
        directory: jest.fn(),
        finalize: jest.fn(async () => {
          errorHandler?.(new Error("archive failed"));
        }),
      };
      archive.on.mockImplementation((event: string, handler: (error: Error) => void) => {
        if (event === "error") errorHandler = handler;
        return archive;
      });

      (archiver as unknown as jest.Mock).mockReturnValue(archive);

      await expect(service["createZipArchive"]("/tmp/source", "/tmp/out.zip")).rejects.toThrow(
        "archive failed"
      );
      // archive 錯誤時先關掉還開著的 output stream。
      expect(mockStream.destroy).toHaveBeenCalledTimes(1);
    });

    it("rejects createZipArchive when the zip output stream errors", async () => {
      // pipe 不會轉送錯誤，output（WriteStream）本來沒有
      // error 監聽器；磁碟滿（ENOSPC）時 Promise 會永遠不結束。
      const mockStream = createMockWritable();
      (fs.createWriteStream as unknown as jest.Mock).mockReturnValueOnce(mockStream);

      const archive = {
        on: jest.fn().mockReturnThis(),
        pipe: jest.fn(),
        directory: jest.fn(),
        finalize: jest.fn().mockResolvedValue(undefined),
      };

      (archiver as unknown as jest.Mock).mockReturnValue(archive);

      const promise = service["createZipArchive"]("/tmp/source", "/tmp/out.zip");
      mockStream.emitEvent("error", new Error("disk full"));

      await expect(promise).rejects.toThrow("disk full");
    });
  });

  describe("query helpers", () => {
    it("returns export job by id", async () => {
      const job = fake<ExportJob>({ id: "job-1" });
      (prisma.exportJob.findUnique as jest.Mock).mockResolvedValueOnce(job);

      const result = await service.getExportJob("job-1");

      expect(result).toBe(job);
      expect(prisma.exportJob.findUnique).toHaveBeenCalledWith({ where: { id: "job-1" } });
    });

    // 自 viewer-privacy.controller 移入兩支狀態轉移；補狀態
    // 條件與原因文案，prisma 參數全文鎖定
    it("markExportJobEnqueueFailed fails only a processing job (queue-full wording)", async () => {
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });

      await service.markExportJobEnqueueFailed({ jobId: "job-1", reason: "queue-full" });

      expect(prisma.exportJob.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: { status: "failed", errorMessage: "匯出系統繁忙，請稍後重新匯出" },
      });
      expect(prisma.exportJob.update).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("markExportJobEnqueueFailed uses distinct wording for enqueue errors", async () => {
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });

      await service.markExportJobEnqueueFailed({ jobId: "job-1", reason: "enqueue-error" });

      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: "processing" },
        data: { status: "failed", errorMessage: "匯出任務未能啟動，請稍後重新匯出" },
      });
    });

    // count=0（已 completed/expired/failed 或列已刪）不覆寫、
    // 不 throw，記 warn 供辨識「入列其實成功」與狀態條件寫錯
    it("markExportJobEnqueueFailed resolves with a warn on zero rows", async () => {
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      await expect(
        service.markExportJobEnqueueFailed({ jobId: "job-1", reason: "queue-full" })
      ).resolves.toBeUndefined();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith("DataExport", expect.stringContaining("job-1"));
    });

    it("markExportJobEnqueueFailed propagates DB errors", async () => {
      const dbError = new Error("db down");
      (prisma.exportJob.updateMany as jest.Mock).mockRejectedValueOnce(dbError);

      await expect(
        service.markExportJobEnqueueFailed({ jobId: "job-1", reason: "enqueue-error" })
      ).rejects.toBe(dbError);
    });

    it("markExportJobFileMissing expires the job scoped to its owner", async () => {
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });

      await service.markExportJobFileMissing({ jobId: "job-1", viewerId: "viewer-1" });

      expect(prisma.exportJob.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.exportJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", viewerId: "viewer-1", status: "completed" },
        data: {
          status: "expired",
          downloadPath: null,
          errorMessage: "匯出檔案已遺失，請重新匯出",
        },
      });
      expect(prisma.exportJob.update).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("markExportJobFileMissing resolves on zero rows and propagates errors", async () => {
      (prisma.exportJob.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });
      await expect(
        service.markExportJobFileMissing({ jobId: "job-1", viewerId: "viewer-1" })
      ).resolves.toBeUndefined();
      // count=0 多半是並行已標 expired，安靜不 warn（與入列標記不同）
      expect(logger.warn).not.toHaveBeenCalled();

      const dbError = new Error("db down");
      (prisma.exportJob.updateMany as jest.Mock).mockRejectedValueOnce(dbError);
      await expect(
        service.markExportJobFileMissing({ jobId: "job-1", viewerId: "viewer-1" })
      ).rejects.toBe(dbError);
    });

    it("returns recent export jobs with fixed ordering and limit", async () => {
      const jobs = fake<ExportJob[]>([{ id: "job-2" }, { id: "job-1" }]);
      (prisma.exportJob.findMany as jest.Mock).mockResolvedValueOnce(jobs);

      const result = await service.getRecentExportJobs("viewer-1");

      expect(result).toBe(jobs);
      expect(prisma.exportJob.findMany).toHaveBeenCalledWith({
        where: { viewerId: "viewer-1" },
        orderBy: { createdAt: "desc" },
        take: 5,
      });
    });
  });

  // 匯出涵蓋清單鎖定。政策不再宣稱「完整副本」，
  // 改以 manifest + schema 分類 + 哨兵值鎖住實際涵蓋與排除。
  describe("export coverage manifest (AEF #30)", () => {
    it("produces exactly the manifest files and never leaks sentinel secrets", async () => {
      const now = new Date("2026-02-20T00:00:00.000Z");
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: "viewer-12345678",
        twitchUserId: "tw-1",
        displayName: "Viewer One",
        avatarUrl: "https://example.com/a.png",
        isAnonymized: false,
        anonymizedAt: null,
        collectionPaused: true,
        consentedAt: now,
        consentVersion: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
        privacyConsent: null,
      });
      // 依實際收到的擁有者條件回傳：條件被刪或帶錯人時，他人的 IP 與瀏覽器
      // 資訊會漏進匯出內容，由下方哨兵值抓到。固定回傳本人紀錄測不出來。
      const auditLogs = [
        { viewerId: "viewer-12345678", ipAddress: "203.0.113.10", userAgent: "OwnBrowser" },
        { viewerId: "viewer-b", ipAddress: "SENTINEL_OTHER_IP", userAgent: "SENTINEL_OTHER_UA" },
      ];
      (prisma.privacyAuditLog.findMany as jest.Mock).mockImplementation(
        async (args: { where?: { viewerId?: string } }) => {
          const owner = args.where?.viewerId;
          return auditLogs.filter((log) => owner === undefined || log.viewerId === owner);
        }
      );
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ id: "streamer-1" });
      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
        { userType: "viewer", channel: { channelName: "ch-1" }, followedAt: now, createdAt: now },
      ]);
      (prisma.viewerDashboardLayout.findMany as jest.Mock).mockResolvedValue([
        { channel: { channelName: "ch-1" }, layout: "[]", updatedAt: now },
      ]);
      (prisma.viewerChannelSummary.findMany as jest.Mock).mockResolvedValue([
        {
          channelName: "ch-1",
          displayName: "Ch One",
          category: null,
          lastWatched: now,
          totalWatchMin: 10,
          messageCount: 3,
          isExternal: false,
          followedAt: now,
          updatedAt: now,
          isLive: true,
          viewerCount: 999,
        },
      ]);
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValue({
        requestedAt: now,
        executionScheduledAt: now,
        status: "pending",
        executionStartedAt: null,
      });
      (prisma.exportJob.findMany as jest.Mock).mockResolvedValue([
        {
          id: "job-0",
          status: "completed",
          expiresAt: now,
          createdAt: now,
          downloadPath: "SENTINEL_PATH",
          errorMessage: "SENTINEL_ERR",
        },
      ]);
      (prisma.viewerMessageClearMarker.findMany as jest.Mock).mockResolvedValue([
        { channelId: null, clearedAt: now, createdAt: now },
      ]);
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { createdAt: now, rotatedAt: now, expiresAt: now, id: "SENTINEL_FID", generation: 7 },
      ]);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
        {
          ownerType: "streamer",
          scopes: "[]",
          status: "active",
          expiresAt: now,
          lastValidatedAt: now,
          createdAt: now,
          updatedAt: now,
          accessToken: "SENTINEL_ACCESS",
          refreshToken: "SENTINEL_REFRESH",
          failureCount: 9,
        },
      ]);
      (prisma.viewerChannelMessage.groupBy as jest.Mock).mockResolvedValue([{ channelId: "ch-1" }]);
      (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
        {
          id: "msg-1",
          channel: { channelName: "ch-1" },
          messageType: "CHAT",
          timestamp: now,
          bitsAmount: null,
          createdAt: now,
          messageText: "SENTINEL_TEXT",
          messageDedupKey: "SENTINEL_DEDUP",
        },
      ]);
      (prisma.extensionHeartbeatDedup.groupBy as jest.Mock).mockResolvedValue([
        { channelId: "ch-1" },
      ]);
      (prisma.extensionHeartbeatDedup.findMany as jest.Mock).mockResolvedValue([
        {
          id: "hb-1",
          channel: { channelName: "ch-1" },
          heartbeatTimestamp: now,
          durationSeconds: 60,
          createdAt: now,
          dedupKey: "SENTINEL_HB",
        },
      ]);
      (prisma.clip.findMany as jest.Mock).mockResolvedValue([
        {
          twitchClipId: "clip-1",
          videoId: null,
          gameId: null,
          title: "Clip",
          url: "https://example.com/c",
          embedUrl: null,
          thumbnailUrl: null,
          viewCount: 1,
          duration: 10,
          createdAt: now,
          creatorId: "SENTINEL_CREATOR_ID",
          creatorName: "SENTINEL_CREATOR",
        },
      ]);
      (prisma.viewerChannelLifetimeStats.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.viewerChannelDailyStat.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.viewerChannelMessageDailyAgg.findMany as jest.Mock).mockResolvedValue([]);

      let produced: string[] = [];
      let allContents = "";
      spyOnPrivate<DataExportService["createZipArchive"]>(
        service,
        "createZipArchive"
      ).mockImplementation(async (exportDir: string) => {
        const walk = async (dir: string, prefix: string): Promise<void> => {
          for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
            else {
              produced.push(rel);
              allContents += await fs.promises.readFile(path.join(dir, entry.name), "utf8");
            }
          }
        };
        await walk(exportDir, "");
      });

      await service["generateExport"]("viewer-12345678", "job-1");

      const expected = EXPORT_FILE_MANIFEST.filter((f) => !("optional" in f && f.optional)).map(
        (f) => f.path
      );
      expect(produced.sort()).toEqual([...expected].sort());
      // 關鍵新涵蓋真的有內容（mock 空陣列假綠防護）
      expect(allContents).toContain('"collectionPaused": true');
      expect(allContents).toContain('"ipAddress": "203.0.113.10"');
      expect(allContents).toContain('"messageType": "CHAT"');
      expect(allContents).toContain('"durationSeconds": 60');
      expect(allContents).toContain('"status": "pending"');
      expect(allContents).toContain("json/message-events.json");
      expect(allContents).toContain("不儲存聊天原文");
      expect(allContents).not.toContain("原始聊天訊息全文等資料不在本匯出範圍");
      for (const sentinel of [
        "SENTINEL_PATH",
        "SENTINEL_ERR",
        "SENTINEL_FID",
        "SENTINEL_ACCESS",
        "SENTINEL_REFRESH",
        "SENTINEL_TEXT",
        "SENTINEL_DEDUP",
        "SENTINEL_HB",
        "SENTINEL_CREATOR",
        "SENTINEL_CREATOR_ID",
        "SENTINEL_OTHER_IP",
        "SENTINEL_OTHER_UA",
      ]) {
        expect(allContents).not.toContain(sentinel);
      }
    });

    it("paginates message events per channel with (timestamp, id) keyset", async () => {
      const ts = new Date("2026-02-20T00:00:00.000Z");
      const page = Array.from({ length: 200 }, (_, i) => ({
        id: `msg-${String(i).padStart(3, "0")}`,
        channel: { channelName: "ch-1" },
        messageType: "CHAT",
        timestamp: ts,
        bitsAmount: null,
        createdAt: ts,
      }));
      (prisma.viewerChannelMessage.groupBy as jest.Mock).mockResolvedValue([{ channelId: "ch-1" }]);
      (prisma.viewerChannelMessage.findMany as jest.Mock)
        .mockResolvedValueOnce(page)
        .mockResolvedValueOnce([]);
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-events-"));
      await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
      await service["generateMessageEventsJson"](exportDir, "viewer-1");
      const findMany = prisma.viewerChannelMessage.findMany as jest.Mock;
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(findMany.mock.calls[1][0].where).toEqual({
        viewerId: "viewer-1",
        channelId: "ch-1",
        OR: [{ timestamp: { gt: ts } }, { timestamp: ts, id: { gt: "msg-199" } }],
      });
      await fs.promises.rm(exportDir, { recursive: true, force: true });
    });

    it("classifies every schema model as exported, excluded, or not personal", async () => {
      const schema = await fs.promises.readFile(
        path.join(__dirname, "../../../prisma/schema.prisma"),
        "utf8"
      );
      const models = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
      // 新增 model 時必須在此分類：匯出、排除附理由、或非個人資料。
      const classification: Record<string, string> = {
        Streamer: "exported: streamer.json",
        Viewer: "exported: profile.json (tokenVersion excluded: security)",
        ViewerMessageClearMarker: "exported: account-records.json",
        RefreshTokenFamily: "exported times only: account-records.json (fid/generation excluded)",
        Channel: "exported own channels: streamer.json (live cache fields excluded)",
        StreamSession: "exported: stream-sessions.json",
        StreamMetric: "excluded: minute-level channel aggregate, daily exported",
        ViewerChannelDailyStat: "exported: watch-time-stats.json + csv",
        WatchTimeRecalcQueue: "excluded: transient job queue, content in daily stats",
        ViewerChannelMessage:
          "exported: message-events.json (text never stored, dedupKey excluded)",
        ExtensionHeartbeatDedup: "exported: extension-heartbeats.json (dedupKey excluded)",
        ViewerChannelMessageDailyAgg: "exported: message-stats.json + csv",
        TwitchToken: "exported metadata only: account-records.json (token bodies excluded)",
        SystemSetting: "not personal: system config",
        ListenerInstance: "not personal: infrastructure",
        ChannelListenerLock: "not personal: infrastructure lock",
        UserFollow: "exported: follows.json (both user types)",
        ViewerChannelLifetimeStats: "exported: lifetime-stats.json",
        ViewerChannelSummary: "exported: channel-summaries.json (live snapshot fields excluded)",
        ChannelHourlyStat: "excluded: hourly channel aggregate, daily exported",
        ViewerDashboardLayout: "exported: dashboard-layouts.json",
        ViewerPrivacyConsent: "exported: privacy-settings.json (optional file)",
        DeletionRequest: "exported: account-records.json",
        ExportJob: "exported: account-records.json (downloadPath/errorMessage excluded)",
        DataRetentionLog: "exported: account-records.json",
        PrivacyAuditLog: "exported: privacy-audit-log.json",
        ViewerChannelVideo: "not personal: channel video cache",
        ViewerChannelClip: "not personal: channel clip cache",
        Video: "exported: streamer.json",
        Clip: "exported: streamer.json (creator fields excluded for own channel)",
        StreamerSettingTemplate: "exported: streamer.json",
        SubscriptionSnapshot: "exported: streamer.json",
        CheerEvent: "exported given: cheer-events.json; received detail excluded (third party)",
        CheerDailyAgg: "exported: streamer.json",
      };
      expect(Object.keys(classification).sort()).toEqual([...models].sort());
    });
  });
});
