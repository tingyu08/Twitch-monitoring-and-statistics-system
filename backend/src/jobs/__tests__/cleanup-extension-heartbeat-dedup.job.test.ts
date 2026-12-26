/* eslint-disable @typescript-eslint/no-require-imports -- resetModules 後同步重載模組需要 require */
/**
 * CleanupExtensionHeartbeatDedupJob 單元測試（第 6 輪審查 VZ / rescore TEST-4）。
 *
 * SQL 本身的刪除語意由 .pg.test.ts 在真 PostgreSQL 驗；這支驗 run() 的
 * 分批迴圈、cutoff 計算、錯誤吞掉與 isRunning 重置、防重入、cron 註冊。
 * Prisma.sql 與 db-retry 用真的：斷言 Sql.values 是 [cutoff, batch]，
 * 暫時性錯誤真的走重試。env 常數在模組載入時讀，每案 resetModules 重載。
 */

export {};

const mockExecuteRaw = jest.fn();
const mockCronSchedule = jest.fn((..._args: unknown[]) => ({
  stop: jest.fn(),
  destroy: jest.fn(),
}));
const mockRunWithWriteGuard = jest.fn(
  async (_key: string, op: () => Promise<unknown>, _options?: unknown) => op()
);
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.mock("../../db/prisma", () => ({
  prisma: { $executeRaw: (...args: unknown[]) => mockExecuteRaw(...args) },
}));
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: (...args: unknown[]) => mockCronSchedule(...args) },
}));
jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: (key: string, op: () => Promise<unknown>, options?: unknown) =>
    mockRunWithWriteGuard(key, op, options),
}));
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");

interface LoadedJob {
  CleanupExtensionHeartbeatDedupJob: new () => { run: () => Promise<void> };
  cleanupExtensionHeartbeatDedupJobInstance: { run: () => Promise<void> };
  startCleanupExtensionHeartbeatDedupJob: () => unknown;
}

/** 設定 env 後重載 job 模組（常數在載入時讀 env）。 */
function loadJob(env: Record<string, string | undefined> = {}): LoadedJob {
  for (const key of [
    "CLEANUP_HEARTBEAT_DEDUP_CRON",
    "HEARTBEAT_DEDUP_RETENTION_DAYS",
    "HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE",
  ]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  jest.resetModules();
  return require("../cleanup-extension-heartbeat-dedup.job") as LoadedJob;
}

function lastSqlValues(): unknown[] {
  const sql = mockExecuteRaw.mock.calls[mockExecuteRaw.mock.calls.length - 1][0] as {
    values: unknown[];
    strings: string[];
  };
  return sql.values;
}

describe("CleanupExtensionHeartbeatDedupJob（VZ / TEST-4）", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecuteRaw.mockResolvedValue(0);
    jest.useFakeTimers();
    jest.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...savedEnv };
  });

  it("分批刪除：滿批續刪、不足一批停，write guard 帶 bulkDelete", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob({
      HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE: "2",
    });
    mockExecuteRaw.mockResolvedValueOnce(2).mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    await new CleanupExtensionHeartbeatDedupJob().run();

    expect(mockExecuteRaw).toHaveBeenCalledTimes(3);
    expect(mockRunWithWriteGuard).toHaveBeenCalledTimes(3);
    expect(mockRunWithWriteGuard).toHaveBeenCalledWith(
      "cleanup-heartbeat-dedup:delete",
      expect.any(Function),
      { bulkDelete: true }
    );
    const sql = mockExecuteRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join("?")).toContain("DELETE FROM extension_heartbeat_dedups");
    expect(sql.strings.join("?")).toContain('"createdAt" <');
    expect(sql.values).toEqual([new Date(NOW_MS - 14 * DAY_MS), 2]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("刪除 5 筆（保留 14 天）")
    );
    expect(mockLogger.error).not.toHaveBeenCalled();
    // WV：刪除筆數記 succeeded
    const { getJobStatusSnapshot } = require("../../utils/job-status");
    const entry = getJobStatusSnapshot().find(
      (j: { jobName: string }) => j.jobName === "cleanup-extension-heartbeat-dedup"
    );
    expect(entry?.lastOutcome).toBe("success");
    expect(entry?.lastSucceeded).toBe(5);
  });

  it("剛好刪滿一批時再跑一批確認歸零才停", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob({
      HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE: "2",
    });
    mockExecuteRaw.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    await new CleanupExtensionHeartbeatDedupJob().run();

    expect(mockExecuteRaw).toHaveBeenCalledTimes(2);
  });

  it("沒有過期資料時不記完成 log", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob();
    await new CleanupExtensionHeartbeatDedupJob().run();
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(lastSqlValues()).toEqual([new Date(NOW_MS - 14 * DAY_MS), 2000]);
    expect(mockLogger.info).not.toHaveBeenCalled();
  });

  // VZ 真 bug：retention 設 0/負數會刪光 dedup 列（24h 內重送失去 DB 去重
  // 與區間裁剪、重複計時）；非數字變 Invalid Date 讓清理永遠失敗。
  it.each([
    ["0", 14], // 0 視為未設定，回預設 14 天（比下限 2 天更保守）
    ["-5", 2],
    ["1", 2],
    ["abc", 14],
    ["30", 30],
  ])("HEARTBEAT_DEDUP_RETENTION_DAYS=%s 時 cutoff 為 %i 天前", async (raw, days) => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob({
      HEARTBEAT_DEDUP_RETENTION_DAYS: raw,
    });
    await new CleanupExtensionHeartbeatDedupJob().run();
    expect(lastSqlValues()[0]).toEqual(new Date(NOW_MS - days * DAY_MS));
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it("非暫時性錯誤吞掉只記 log，isRunning 重置後可再跑", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob();
    const job = new CleanupExtensionHeartbeatDedupJob();
    const failure = new Error("syntax error");
    mockExecuteRaw.mockRejectedValueOnce(failure);

    await expect(job.run()).resolves.toBeUndefined();
    expect(mockLogger.error).toHaveBeenCalledWith("Jobs", "Heartbeat dedup cleanup 失敗", failure);
    // WV：第一批就拋錯記 failure
    const { getJobStatusSnapshot } = require("../../utils/job-status");
    const entry = getJobStatusSnapshot().find(
      (j: { jobName: string }) => j.jobName === "cleanup-extension-heartbeat-dedup"
    );
    expect(entry?.lastOutcome).toBe("failure");

    mockExecuteRaw.mockResolvedValueOnce(0);
    await job.run();
    expect(mockExecuteRaw).toHaveBeenCalledTimes(2);
  });

  it("暫時性錯誤經 db-retry 重試後成功", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob();
    mockExecuteRaw.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(0);

    const running = new CleanupExtensionHeartbeatDedupJob().run();
    await jest.advanceTimersByTimeAsync(2000);
    await running;

    expect(mockExecuteRaw).toHaveBeenCalledTimes(2);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it("執行中第二次 run 直接跳過，不並發刪除", async () => {
    const { CleanupExtensionHeartbeatDedupJob } = loadJob();
    const job = new CleanupExtensionHeartbeatDedupJob();
    let resolveDelete!: (value: number) => void;
    mockExecuteRaw.mockImplementationOnce(
      () => new Promise<number>((resolve) => (resolveDelete = resolve))
    );

    const first = job.run();
    await job.run();
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("正在執行中，跳過")
    );

    resolveDelete(0);
    await first;
  });

  it("start 註冊預設 cron，callback 跑 instance.run", async () => {
    const { startCleanupExtensionHeartbeatDedupJob } = loadJob();
    const task = startCleanupExtensionHeartbeatDedupJob();

    expect(mockCronSchedule).toHaveBeenCalledTimes(1);
    expect(mockCronSchedule.mock.calls[0][0]).toBe("20 5 * * *");
    // ADP（rescore-2 #13）：台北時間 05:20，程序 TZ=UTC 須明示
    expect(mockCronSchedule.mock.calls[0][2]).toEqual({ timezone: "Asia/Taipei" });
    expect(task).toBe(mockCronSchedule.mock.results[0].value);

    const callback = mockCronSchedule.mock.calls[0][1] as () => Promise<void>;
    await callback();
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
  });

  it("CLEANUP_HEARTBEAT_DEDUP_CRON 可覆寫排程", () => {
    const { startCleanupExtensionHeartbeatDedupJob } = loadJob({
      CLEANUP_HEARTBEAT_DEDUP_CRON: "5 3 * * *",
    });
    startCleanupExtensionHeartbeatDedupJob();
    expect(mockCronSchedule.mock.calls[0][0]).toBe("5 3 * * *");
  });
});
