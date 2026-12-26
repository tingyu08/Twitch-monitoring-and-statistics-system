/**
 * watch-time-reconciliation.job.ts 單元測試
 * 唯讀對帳：只 log 彙總、不改資料、不記 viewer 明文。
 */

jest.mock("../../db/prisma", () => ({
  prisma: { $queryRaw: jest.fn() },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { WatchTimeReconciliationJob } from "../watch-time-reconciliation.job";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

const queryRaw = prisma.$queryRaw as jest.Mock;

function tableRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    totalPairs: 10,
    higherPairs: 0,
    lowerPairs: 0,
    maxHigherDiffMinutes: null,
    maxLowerDiffMinutes: null,
    missingStoredPairs: 0,
    ...overrides,
  };
}

describe("WatchTimeReconciliationJob", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
  });

  it("無漂移時回傳彙總並記 info，不記 warn", async () => {
    // lifetime+summary 單支合併查詢，zero-watch 第二支、拆欄不一致第三支
    queryRaw
      .mockResolvedValueOnce([
        {
          lifetime: tableRow(),
          summary: tableRow({ totalPairs: 8, missingStoredPairs: 2 }),
        },
      ])
      .mockResolvedValueOnce([{ count: BigInt(0) }])
      .mockResolvedValueOnce([{ count: BigInt(0) }]);

    const result = await new WatchTimeReconciliationJob().run(new Date("2026-12-25T02:40:00Z"));

    expect(result?.hasDrift).toBe(false);
    expect(result?.lifetime.totalPairs).toBe(10);
    expect(result?.summary.missingStoredPairs).toBe(2);
    expect(result?.zeroWatchClosedDays).toBe(0);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    // 零時數日查詢只算從未重算（source='chat'）且重算資格相符者，
    // 合法 0 秒（重算後 source='message'、關閉 collectDailyWatchTime 等）
    // 不得計入，否則 hasDrift 永久為真。
    const zeroSql = (queryRaw.mock.calls[1][0].strings as string[]).join("?");
    expect(zeroSql).toContain("source = 'chat'");
    expect(zeroSql).toContain('"collectDailyWatchTime" = false');
    expect(zeroSql).toContain('"collectionPaused" = false');
  });

  it("偏高/偏低/零時數日存在時記 warn 彙總（含最大差異）", async () => {
    queryRaw
      .mockResolvedValueOnce([
        {
          lifetime: tableRow({
            higherPairs: 3,
            maxHigherDiffMinutes: 120,
            lowerPairs: 1,
            maxLowerDiffMinutes: 45,
          }),
          summary: tableRow({ lowerPairs: 2, maxLowerDiffMinutes: 9 }),
        },
      ])
      .mockResolvedValueOnce([{ count: BigInt(4) }])
      .mockResolvedValueOnce([{ count: BigInt(0) }]);

    const result = await new WatchTimeReconciliationJob().run();

    expect(result?.hasDrift).toBe(true);
    expect(result?.lifetime.maxHigherDiffMinutes).toBe(120);
    expect(result?.summary.maxLowerDiffMinutes).toBe(9);
    expect(result?.zeroWatchClosedDays).toBe(4);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = (logger.warn as jest.Mock).mock.calls[0][1] as string;
    expect(message).toContain("偏高 3（最大 120 分）");
    expect(message).toContain("有訊息但從未重算的已關閉日 4 筆");
    expect(message).toContain("未修改資料");
    // drift 是資料發現不是 job 失敗，仍記 success
    expect(jobEntry("watch-time-reconciliation")?.lastOutcome).toBe("success");
  });

  it("拆欄不一致列只計數不算漂移（寫入路徑會正規化）", async () => {
    queryRaw
      .mockResolvedValueOnce([{ lifetime: tableRow(), summary: tableRow() }])
      .mockResolvedValueOnce([{ count: BigInt(0) }])
      .mockResolvedValueOnce([{ count: BigInt(7) }]);

    const result = await new WatchTimeReconciliationJob().run();

    expect(result?.hasDrift).toBe(false);
    expect(result?.splitInconsistentRows).toBe(7);
    const message = (logger.info as jest.Mock).mock.calls[0][1] as string;
    expect(message).toContain("拆欄不一致列 7 筆");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("查詢失敗時回傳 null 並記 error，不拋出", async () => {
    queryRaw.mockRejectedValue(new Error("db down"));

    const result = await new WatchTimeReconciliationJob().run();

    expect(result).toBeNull();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(jobEntry("watch-time-reconciliation")?.lastOutcome).toBe("failure");
  });

  // 純唯讀查詢卡住 10 分鐘逾時自己結束、記 failure，
  // isRunning 釋放、下一輪可再跑
  it("查詢卡住逾時後記 failure 並釋放 isRunning（YY）", async () => {
    jest.useFakeTimers();
    try {
      queryRaw.mockReturnValue(new Promise(() => {}));
      const job = new WatchTimeReconciliationJob();
      const run = job.run();
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(run).resolves.toBeNull();
      expect(jobEntry("watch-time-reconciliation")?.lastOutcome).toBe("failure");
      queryRaw
        .mockResolvedValueOnce([{ lifetime: tableRow(), summary: tableRow() }])
        .mockResolvedValueOnce([{ count: BigInt(0) }])
        .mockResolvedValueOnce([{ count: BigInt(0) }]);
      await expect(job.run()).resolves.not.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("執行中重入直接跳過", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    queryRaw.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    const job = new WatchTimeReconciliationJob();
    const first = job.run();
    const second = await job.run();
    expect(second).toBeNull();
    // 循序查詢：resolve 第一支後第二支才建立，逐支放行到跑完
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    while (!settled) {
      resolvers.splice(0).forEach((resolve) => resolve([{ count: BigInt(0) }]));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await first;
  });
});
