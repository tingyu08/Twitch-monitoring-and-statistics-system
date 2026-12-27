/**
 * Tests for DataRetentionJob
 * Covers: 過期訊息刪除、stream_metrics 降採樣（截止日、分批、write guard、錯誤處理）
 */

jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([{ remaining: false }]),
    streamMetric: { findFirst: jest.fn() },
    viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    systemSetting: { findUnique: jest.fn(), upsert: jest.fn() },
  },
}));

jest.mock("../../services/account-deletion.service", () => ({
  accountDeletionService: {
    executeExpiredDeletions: jest.fn(),
  },
}));

jest.mock("../../services/retention-cleanup.service", () => ({
  cleanupCheerIdentityRetention: jest.fn().mockResolvedValue(0),
  cleanupPrivacyAuditIpRetention: jest.fn().mockResolvedValue(0),
  purgeOrphanChannels: jest.fn().mockResolvedValue(0),
  anonymizeDeletedChannels: jest.fn().mockResolvedValue(0),
}));

jest.mock("../../services/data-export.service", () => ({
  dataExportService: {
    cleanupExpiredExports: jest.fn(),
    sweepStaleExportTempDirs: jest.fn(),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn(async (_key: string, op: () => Promise<unknown>) => op()),
}));

jest.mock("node-cron", () => {
  const mockSchedule = jest.fn();
  return {
    default: { schedule: mockSchedule },
    schedule: mockSchedule,
  };
});

// 讓 Prisma.sql 回傳可檢查的結構，用 SQL 內容分辨是哪一個步驟的查詢
jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      text: strings.join("?"),
      values,
    }),
  },
}));

import { prisma } from "../../db/prisma";
import { accountDeletionService } from "../../services/account-deletion.service";
import { dataExportService } from "../../services/data-export.service";
import {
  anonymizeDeletedChannels,
  cleanupCheerIdentityRetention,
  cleanupPrivacyAuditIpRetention,
  purgeOrphanChannels,
} from "../../services/retention-cleanup.service";
import { logger } from "../../utils/logger";
import { runWithWriteGuard } from "../../utils/job-write-guard";
import { DataRetentionJob } from "../data-retention.job";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

type FakeSql = { text: string; values: unknown[] };

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// 固定「現在」在小時中間，驗證截止點會往下取整點
const NOW_MS = Date.parse("2026-12-11T03:25:00.000Z");
const CUTOFF_HOUR_MS = Date.parse("2026-11-11T03:00:00.000Z");

const executeRawMock = prisma.$executeRaw as unknown as jest.Mock;
const queryRawMock = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
const findFirstMetricMock = prisma.streamMetric.findFirst as unknown as jest.Mock;
const findSettingMock = prisma.systemSetting.findUnique as unknown as jest.Mock;
const upsertSettingMock = prisma.systemSetting.upsert as unknown as jest.Mock;

/** 水印設在截止整點前一天：剛好一個視窗 */
function mockWatermark(iso: string | null): void {
  findSettingMock.mockResolvedValue(iso === null ? null : { value: iso });
}

function watermarkWrites(): string[] {
  return upsertSettingMock.mock.calls.map(([args]) => args.update.value as string);
}

function callsTouching(table: string): FakeSql[] {
  return executeRawMock.mock.calls
    .map(([query]) => query as FakeSql)
    .filter((query) => query.text.includes(table));
}

function mockExecuteRaw(downsampleResults: Array<number | Error>, messageDeleted = 0): void {
  const queue = [...downsampleResults];
  executeRawMock.mockImplementation(async (query: FakeSql) => {
    if (query.text.includes("viewer_channel_messages")) {
      return messageDeleted;
    }
    // refresh family 過期清理，不消耗降採樣結果佇列
    if (query.text.includes("refresh_token_families")) {
      return 0;
    }
    // watch-time 重算待辦過期清理，同上
    if (query.text.includes("watch_time_recalc_queue")) {
      return 0;
    }
    const next = queue.shift() ?? 0;
    if (next instanceof Error) {
      throw next;
    }
    return next;
  });
}

function expectDateNear(actual: unknown, expectedMs: number): void {
  expect(actual).toBeInstanceOf(Date);
  expect(Math.abs((actual as Date).getTime() - expectedMs)).toBeLessThan(60_000);
}

describe("DataRetentionJob", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    (accountDeletionService.executeExpiredDeletions as jest.Mock).mockResolvedValue({
      processed: 0,
      success: 0,
      failed: 0,
    });
    (dataExportService.cleanupExpiredExports as jest.Mock).mockResolvedValue({
      cleaned: 0,
      failed: 0,
    });
    jest.spyOn(Date, "now").mockReturnValue(NOW_MS);
    mockWatermark(new Date(CUTOFF_HOUR_MS - DAY_MS).toISOString());
    findFirstMetricMock.mockResolvedValue(null);
    upsertSettingMock.mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("啟動", () => {
    it("start() 時清一次逾時的匯出暫存目錄", async () => {
      const cron = jest.requireMock("node-cron") as { schedule: jest.Mock };
      cron.schedule.mockReturnValue({ stop: jest.fn() });
      (dataExportService.sweepStaleExportTempDirs as jest.Mock).mockRejectedValueOnce(
        new Error("sweep failed")
      );
      const job = new DataRetentionJob();

      job.start();
      await new Promise((resolve) => setImmediate(resolve));

      expect(dataExportService.sweepStaleExportTempDirs).toHaveBeenCalledTimes(1);
      // 失敗只 log，不影響排程啟動
      expect(logger.error).toHaveBeenCalledWith(
        "DataRetention",
        "啟動時清理匯出暫存目錄失敗",
        expect.any(Error)
      );
      job.stop();
    });
  });

  describe("過期訊息", () => {
    it("仍會刪除 90 天前的聊天室訊息", async () => {
      mockExecuteRaw([0]);

      await new DataRetentionJob().execute();

      const [messageQuery] = callsTouching("viewer_channel_messages");
      expect(messageQuery).toBeDefined();
      // 訊息截止用 new Date()（真實時間），不受 Date.now spy 影響
      expectDateNear(messageQuery!.values[0], new Date().getTime() - 90 * DAY_MS);
    });

    it("帳號刪除步驟失敗時仍執行訊息清除與降採樣，並以 error 總結", async () => {
      (accountDeletionService.executeExpiredDeletions as jest.Mock).mockRejectedValueOnce(
        new Error("deletion down")
      );
      mockExecuteRaw([0]);
      const job = new DataRetentionJob();
      const deleteSpy = jest.spyOn(
        job as unknown as { batchDeleteViewerMessages: (before: Date) => Promise<number> },
        "batchDeleteViewerMessages"
      );

      await job.execute();

      expect(logger.error).toHaveBeenCalledWith(
        "DataRetention",
        expect.stringContaining("帳號刪除"),
        expect.objectContaining({ message: "deletion down" })
      );
      expect(dataExportService.cleanupExpiredExports).toHaveBeenCalledTimes(1);
      // 7 天前清除標記全表清理
      expect(prisma.viewerMessageClearMarker.deleteMany).toHaveBeenCalledWith({
        where: { clearedAt: { lt: expect.any(Date) } },
      });
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(callsTouching("viewer_channel_messages")).toHaveLength(1);
      expect(callsTouching("stream_metrics")).toHaveLength(1);
      expect(logger.error).toHaveBeenCalledWith(
        "DataRetention",
        "Job 執行完成，但 1 個步驟失敗: 帳號刪除"
      );
      expect(logger.info).not.toHaveBeenCalledWith("DataRetention", "Job 執行完成");
      // 一步失敗整輪 partial（10 步，成功 9/10 步）
      expect(jobEntry("data-retention")?.lastOutcome).toBe("partial");
      expect(jobEntry("data-retention")?.lastSucceeded).toBe(9);
      expect(jobEntry("data-retention")?.lastFailed).toBe(1);
    });

    it("WV：帳號刪除 inner failed>0 讓該步驟算失敗一步", async () => {
      (accountDeletionService.executeExpiredDeletions as jest.Mock).mockResolvedValueOnce({
        processed: 3,
        success: 1,
        failed: 2,
      });
      mockExecuteRaw([0]);

      await new DataRetentionJob().execute();

      expect(jobEntry("data-retention")?.lastOutcome).toBe("partial");
      expect(jobEntry("data-retention")?.lastFailed).toBe(1);
      expect(jobEntry("data-retention")?.lastError?.code).toBe("ACCOUNT_DELETION_FAILED");
    });

    it("全部步驟成功時以 info 總結，不記 error", async () => {
      mockExecuteRaw([0]);

      await new DataRetentionJob().execute();

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith("DataRetention", "Job 執行完成");
      expect(jobEntry("data-retention")?.lastOutcome).toBe("success");
      expect(jobEntry("data-retention")?.lastSucceeded).toBe(10);
      // 保留清理四段各為獨立步驟
      expect(cleanupCheerIdentityRetention).toHaveBeenCalledTimes(1);
      expect(cleanupPrivacyAuditIpRetention).toHaveBeenCalledTimes(1);
      expect(purgeOrphanChannels).toHaveBeenCalledTimes(1);
      expect(anonymizeDeletedChannels).toHaveBeenCalledTimes(1);
    });
  });

  describe("stream_metrics 降採樣", () => {
    it("只處理 [水印, 30 天前的整點) 的視窗，並以每批 2000 個小時區段執行", async () => {
      mockExecuteRaw([3]);

      await new DataRetentionJob().execute();

      const downsampleQueries = callsTouching("stream_metrics");
      expect(downsampleQueries).toHaveLength(1);
      const [query] = downsampleQueries;
      // SQL 參數順序：target(from, before, batch) → removed(from, before)
      // merged 依 removed RETURNING 計算，多實例並行不寫重複列
      expect(query!.text).toContain("RETURNING");
      expect(query!.text).toContain("FROM removed");
      expect(query!.values[0]).toEqual(new Date(CUTOFF_HOUR_MS - DAY_MS));
      expect(query!.values[1]).toEqual(new Date(CUTOFF_HOUR_MS));
      expect(query!.values[2]).toBe(2000);
      expect(query!.text).toContain('"timestamp" >= ?');
      // 視窗跑完才推進水印
      expect(watermarkWrites()).toEqual([new Date(CUTOFF_HOUR_MS).toISOString()]);
    });

    it("視窗仍有未合併區段時不推進水印", async () => {
      mockExecuteRaw([0]);
      queryRawMock.mockResolvedValueOnce([{ remaining: true }]);

      await new DataRetentionJob().execute();

      expect(watermarkWrites()).toEqual([]);
      // 降採樣沒做完 incomplete，整輪 partial
      expect(jobEntry("data-retention")?.lastOutcome).toBe("partial");
      expect(jobEntry("data-retention")?.lastError?.code).toBe("DOWNSAMPLE_INCOMPLETE");
    });

    it("水印已到截止整點時完全不掃 stream_metrics", async () => {
      mockWatermark(new Date(CUTOFF_HOUR_MS).toISOString());
      mockExecuteRaw([]);

      await new DataRetentionJob().execute();

      expect(callsTouching("stream_metrics")).toHaveLength(0);
      expect(findFirstMetricMock).not.toHaveBeenCalled();
      expect(upsertSettingMock).not.toHaveBeenCalled();
    });

    it("沒有水印時從最舊一筆所在整點開始，按天補完積壓", async () => {
      mockWatermark(null);
      findFirstMetricMock.mockResolvedValue({
        timestamp: new Date(CUTOFF_HOUR_MS - 2 * DAY_MS - 30 * 60 * 1000 + 7 * 60 * 1000),
      });
      mockExecuteRaw([5, 0, 1]);

      await new DataRetentionJob().execute();

      const firstHour = CUTOFF_HOUR_MS - 2 * DAY_MS - HOUR_MS;
      const windows = callsTouching("stream_metrics").map((q) => [
        (q.values[0] as Date).getTime(),
        (q.values[1] as Date).getTime(),
      ]);
      expect(windows).toEqual([
        [firstHour, firstHour + DAY_MS],
        [firstHour + DAY_MS, firstHour + 2 * DAY_MS],
        [firstHour + 2 * DAY_MS, CUTOFF_HOUR_MS],
      ]);
      expect(watermarkWrites()).toEqual([
        new Date(firstHour + DAY_MS).toISOString(),
        new Date(firstHour + 2 * DAY_MS).toISOString(),
        new Date(CUTOFF_HOUR_MS).toISOString(),
      ]);
      expect(logger.info).toHaveBeenCalledWith(
        "DataRetention",
        expect.stringContaining("合併了 6")
      );
    });

    it("表是空的時直接把水印設到截止整點", async () => {
      mockWatermark(null);
      mockExecuteRaw([]);

      await new DataRetentionJob().execute();

      expect(callsTouching("stream_metrics")).toHaveLength(0);
      expect(watermarkWrites()).toEqual([new Date(CUTOFF_HOUR_MS).toISOString()]);
    });

    it("視窗中途失敗不推進水印，下次從同一視窗重跑", async () => {
      mockExecuteRaw([2000, new Error("deadlock")]);
      const job = new DataRetentionJob();

      await job.execute();

      expect(upsertSettingMock).not.toHaveBeenCalled();

      executeRawMock.mockClear();
      mockExecuteRaw([0]);
      await job.execute();

      const [query] = callsTouching("stream_metrics");
      expect(query!.values[0]).toEqual(new Date(CUTOFF_HOUR_MS - DAY_MS));
    });

    it("批次滿載時繼續下一批，直到某批不足一整批為止", async () => {
      mockExecuteRaw([2000, 2000, 7]);

      await new DataRetentionJob().execute();

      expect(callsTouching("stream_metrics")).toHaveLength(3);
      expect(logger.info).toHaveBeenCalledWith("DataRetention", expect.stringContaining("4007"));
    });

    it("沒有可合併的資料時只查一次", async () => {
      mockExecuteRaw([0]);

      await new DataRetentionJob().execute();

      expect(callsTouching("stream_metrics")).toHaveLength(1);
    });

    it("使用自己的 write guard key，不和訊息刪除共用", async () => {
      mockExecuteRaw([1]);

      await new DataRetentionJob().execute();

      expect(runWithWriteGuard).toHaveBeenCalledWith(
        "data-retention:downsample-stream-metrics",
        expect.any(Function),
        { bulkDelete: true }
      );
    });

    it("可用 STREAM_METRIC_RAW_RETENTION_DAYS 與 STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE 調整", async () => {
      const previousDays = process.env.STREAM_METRIC_RAW_RETENTION_DAYS;
      const previousBatch = process.env.STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE;
      process.env.STREAM_METRIC_RAW_RETENTION_DAYS = "7";
      process.env.STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE = "50";
      try {
        // 設定值在模組載入時讀取，要在獨立 registry 重新載入；裡面的 mock 也是新的一份。
        // npm test 開了 --experimental-vm-modules，await import() 會走 ESM 路徑而失敗，
        // 所以照 config/__tests__/env.test.ts 的做法用 require
        let IsolatedJob!: typeof DataRetentionJob;
        let isolatedExecuteRaw!: jest.Mock;
        let isolatedPrisma!: typeof prisma;
        let isolatedDeletion!: jest.Mock;
        let isolatedExports!: jest.Mock;
        jest.isolateModules(() => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          IsolatedJob = require("../data-retention.job").DataRetentionJob;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          isolatedPrisma = require("../../db/prisma").prisma;
          isolatedExecuteRaw = isolatedPrisma.$executeRaw as unknown as jest.Mock;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          isolatedDeletion = require("../../services/account-deletion.service")
            .accountDeletionService.executeExpiredDeletions;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          isolatedExports = require("../../services/data-export.service").dataExportService
            .cleanupExpiredExports;
        });
        isolatedDeletion.mockResolvedValue({ processed: 0, success: 0, failed: 0 });
        isolatedExports.mockResolvedValue({ cleaned: 0, failed: 0 });
        isolatedExecuteRaw.mockResolvedValue(0);
        (isolatedPrisma.systemSetting.findUnique as unknown as jest.Mock).mockResolvedValue({
          value: new Date(NOW_MS - 8 * DAY_MS).toISOString(),
        });
        (isolatedPrisma.systemSetting.upsert as unknown as jest.Mock).mockResolvedValue({});

        await new IsolatedJob().execute();

        const [query] = isolatedExecuteRaw.mock.calls
          .map(([q]) => q as FakeSql)
          .filter((q) => q.text.includes("stream_metrics"));
        expect(query).toBeDefined();
        expect(query!.values[1]).toEqual(new Date(Date.parse("2026-12-04T03:00:00.000Z")));
        expect(query!.values[2]).toBe(50);
      } finally {
        restoreEnv("STREAM_METRIC_RAW_RETENTION_DAYS", previousDays);
        restoreEnv("STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE", previousBatch);
      }
    });

    it("降採樣失敗時記錄錯誤，且下次仍可再執行", async () => {
      mockExecuteRaw([new Error("disk full")]);
      const job = new DataRetentionJob();

      await job.execute();

      expect(logger.error).toHaveBeenCalledWith(
        "DataRetention",
        expect.any(String),
        expect.objectContaining({ message: "disk full" })
      );

      mockExecuteRaw([0]);
      await job.execute();
      expect(logger.warn).not.toHaveBeenCalledWith(
        "DataRetention",
        expect.stringContaining("跳過")
      );
    });
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
