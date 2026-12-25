jest.mock("../logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe("runWithWriteGuard", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let runWithWriteGuard: typeof import("../job-write-guard").runWithWriteGuard;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.resetModules();
    // 設定 keyed mode 並且 gap = 0（測試環境）
    process.env.JOB_WRITE_GUARD_MODE = "keyed";
    process.env.JOB_WRITE_GAP_MS = "0";
    ({ runWithWriteGuard } = await import("../job-write-guard"));
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    delete process.env.JOB_WRITE_GUARD_MODE;
    delete process.env.JOB_WRITE_GAP_MS;
    delete process.env.JOB_BULK_DELETE_WRITE_GAP_MS;
  });

  it("應執行 operation 並回傳結果", async () => {
    const operation = jest.fn().mockResolvedValue("result");
    const promise = runWithWriteGuard("unique-success:write", operation);
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result).toBe("result");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("operation 拋出錯誤時應傳遞錯誤", async () => {
    const operation = jest.fn().mockRejectedValue(new Error("DB error"));
    const promise = runWithWriteGuard("unique-error:write", operation);
    // XJ：先掛 rejects 斷言再推 timer，避免 rejection 在 await 前無人接。
    const assertion = expect(promise).rejects.toThrow("DB error");
    await jest.runAllTimersAsync();
    await assertion;
  });

  it("相同 key 的 job 應串行執行（不並發）", async () => {
    const order: number[] = [];
    const op1 = jest.fn(async () => {
      order.push(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      order.push(2);
    });
    const op2 = jest.fn(async () => {
      order.push(3);
    });

    const p1 = runWithWriteGuard("resource:op1", op1);
    const p2 = runWithWriteGuard("resource:op2", op2);

    await jest.runAllTimersAsync();
    await Promise.all([p1, p2]);

    // op1 應在 op2 之前完成（1, 2 在 3 之前）
    expect(order.indexOf(2)).toBeLessThan(order.indexOf(3));
  });

  it("不同 key 的 job 應可以並發執行", async () => {
    const started: string[] = [];
    const op1 = jest.fn(async () => {
      started.push("A");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    const op2 = jest.fn(async () => {
      started.push("B");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    const p1 = runWithWriteGuard("resource-a:op", op1);
    const p2 = runWithWriteGuard("resource-b:op", op2);

    await jest.runAllTimersAsync();
    await Promise.all([p1, p2]);

    // 兩個 job 都應執行
    expect(started).toContain("A");
    expect(started).toContain("B");
  });

  it("未設 JOB_WRITE_GAP_MS 時預設間隔為 0，同 key 第二次寫入不等待", async () => {
    jest.resetModules();
    delete process.env.JOB_WRITE_GAP_MS;
    ({ runWithWriteGuard } = await import("../job-write-guard"));

    await runWithWriteGuard("resource:op", async () => undefined);
    const startedAt: number[] = [];
    const promise = runWithWriteGuard("resource:op", async () => {
      startedAt.push(Date.now());
    });
    // 不推進任何 timer，第二個 operation 也應已開始
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(startedAt).toHaveLength(1);
    await promise;
  });

  it("bulkDelete 保留節流：同 key 第二次大量刪除至少間隔 300ms", async () => {
    jest.resetModules();
    delete process.env.JOB_WRITE_GAP_MS;
    delete process.env.JOB_BULK_DELETE_WRITE_GAP_MS;
    ({ runWithWriteGuard } = await import("../job-write-guard"));

    await runWithWriteGuard("cleanup:delete", async () => undefined, { bulkDelete: true });
    const startedAt: number[] = [];
    const promise = runWithWriteGuard(
      "cleanup:delete",
      async () => {
        startedAt.push(Date.now());
      },
      { bulkDelete: true }
    );
    await jest.advanceTimersByTimeAsync(299);
    expect(startedAt).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    await promise;
    expect(startedAt).toHaveLength(1);
  });

  it("global mode 下應使用全域鎖", async () => {
    process.env.JOB_WRITE_GUARD_MODE = "global";
    const operation = jest.fn().mockResolvedValue(42);
    const promise = runWithWriteGuard("any:job", operation);
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result).toBe(42);
  });

  it("job 沒有 : 分隔符時應以整個名稱作為 key", async () => {
    const operation = jest.fn().mockResolvedValue("ok");
    const promise = runWithWriteGuard("simplejob", operation);
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result).toBe("ok");
  });

  it("production + Turso 預設應使用 keyed mode 而非 global", async () => {
    jest.resetModules();
    process.env.NODE_ENV = "production";
    process.env.DATABASE_URL = "libsql://example.turso.io";
    delete process.env.JOB_WRITE_GUARD_MODE;
    process.env.JOB_WRITE_GAP_MS = "0";

    ({ runWithWriteGuard } = await import("../job-write-guard"));

    const order: number[] = [];
    const op1 = jest.fn(async () => {
      order.push(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      order.push(3);
    });
    const op2 = jest.fn(async () => {
      order.push(2);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    const p1 = runWithWriteGuard("resource-a:op", op1);
    const p2 = runWithWriteGuard("resource-b:op", op2);

    await jest.runAllTimersAsync();
    await Promise.all([p1, p2]);

    expect(order.indexOf(2)).toBeLessThan(order.indexOf(3));
  });
});
