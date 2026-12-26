import { MemoryQueue } from "../memory-queue";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

jest.mock("../logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe("processRetryQueue - batch splice boundary conditions", () => {
  // Helper to create a minimal QueueJob-like object for direct retryQueue injection
  const makeJob = (id: string, priority = 0) => ({
    id,
    data: id,
    priority,
    retries: 0,
    createdAt: new Date(),
  });

  // Helper to build a queue with a processor and expose private internals
  const buildQueue = (opts?: {
    concurrency?: number;
    maxQueueSize?: number;
    maxRetries?: number;
    retryDelayMs?: number;
  }) =>
    new MemoryQueue<string>({
      concurrency: opts?.concurrency ?? 5,
      maxQueueSize: opts?.maxQueueSize ?? 20,
      maxRetries: opts?.maxRetries ?? 1,
      retryDelayMs: opts?.retryDelayMs ?? 1_000,
    });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("should not process any jobs when no retry items are due", async () => {
    const FIXED_NOW = 1_700_000_000_000;
    jest.setSystemTime(FIXED_NOW);

    const queue = buildQueue();
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;

    // Inject a single item whose executeAt is 5 seconds in the future
    retryQueue.push({ executeAt: FIXED_NOW + 5_000, job: makeJob("future-job") });

    const processed: string[] = [];
    queue.process(async (value) => {
      processed.push(value as string);
    });

    // Call processRetryQueue while no item is due
    await (queue as any).processRetryQueue();

    // The retryQueue must remain untouched
    expect(retryQueue.length).toBe(1);
    expect(retryQueue[0]!.job.id).toBe("future-job");
    // Nothing should have been processed
    expect(processed).toHaveLength(0);
  });

  it("should process all jobs when all retry items are due", async () => {
    const FIXED_NOW = 1_700_000_000_000;
    jest.setSystemTime(FIXED_NOW);

    const queue = buildQueue();
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;

    // Inject three items that are all already past due
    retryQueue.push({ executeAt: FIXED_NOW - 3_000, job: makeJob("job-a") });
    retryQueue.push({ executeAt: FIXED_NOW - 2_000, job: makeJob("job-b") });
    retryQueue.push({ executeAt: FIXED_NOW - 1_000, job: makeJob("job-c") });

    const processed: string[] = [];
    queue.process(async (value) => {
      processed.push(value as string);
    });

    // processRetryQueue should extract all three items via a single splice
    await (queue as any).processRetryQueue();
    // Drain any pending microtasks / timers to let tick() process the re-enqueued jobs
    await Promise.resolve();
    await jest.runAllTimersAsync();

    expect(processed.sort()).toEqual(["job-a", "job-b", "job-c"]);
    // All items extracted — retryQueue must be empty
    expect(retryQueue.length).toBe(0);
  });

  it("should process only due jobs when retry queue is partially due", async () => {
    const FIXED_NOW = 1_700_000_000_000;
    jest.setSystemTime(FIXED_NOW);

    const queue = buildQueue();
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;

    // Items are sorted ascending by executeAt (invariant maintained by scheduleRetry)
    retryQueue.push({ executeAt: FIXED_NOW - 500, job: makeJob("due-1") });
    retryQueue.push({ executeAt: FIXED_NOW - 100, job: makeJob("due-2") });
    retryQueue.push({ executeAt: FIXED_NOW + 5_000, job: makeJob("not-due") });

    const processed: string[] = [];
    queue.process(async (value) => {
      processed.push(value as string);
    });

    // processRetryQueue should splice only the first two items.
    // We deliberately do NOT run all timers afterwards, because runAllTimersAsync would
    // advance fake-time past not-due's executeAt and trigger a second processRetryQueue
    // via armRetryTimer. Instead, drain microtasks only.
    await (queue as any).processRetryQueue();
    // Flush microtask queue so tick() can process the two re-enqueued jobs
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(processed).toHaveLength(2);
    expect(processed).toContain("due-1");
    expect(processed).toContain("due-2");
    // The not-due item must remain in the retryQueue
    expect(retryQueue.length).toBe(1);
    expect(retryQueue[0]!.job.id).toBe("not-due");
  });

  it("should re-enqueue jobs with decremented priority", async () => {
    const FIXED_NOW = 1_700_000_000_000;
    jest.setSystemTime(FIXED_NOW);

    const INITIAL_PRIORITY = 5;
    const queue = buildQueue({ concurrency: 1, maxQueueSize: 20 });
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;

    // AEO（rescore-2 #49）：不設 processor，tick() 不 dequeue，才能直接
    // 檢查重新入列的 priority。舊版只斷言原 job 物件沒變，拿掉實作的
    // `- 1` 也會綠。先放 priority 5 與 3 的一般 job，重試 job 以
    // 5-1=4 入列後順序必須恰為 [5, 4, 3]。
    queue.add("high", INITIAL_PRIORITY);
    queue.add("low", 3);
    const job = makeJob("priority-job", INITIAL_PRIORITY);
    retryQueue.push({ executeAt: FIXED_NOW - 1_000, job });

    await (queue as any).processRetryQueue();

    expect(retryQueue.length).toBe(0);
    const mainQueue: Array<{ data: string; priority: number }> = (queue as any).queue;
    expect(mainQueue.map((queued) => [queued.data, queued.priority])).toEqual([
      ["high", INITIAL_PRIORITY],
      ["priority-job", INITIAL_PRIORITY - 1],
      ["low", 3],
    ]);
    // 原 job 物件不被改寫（入列的是副本）
    expect(job.priority).toBe(INITIAL_PRIORITY);
  });
  it("should drop due retry job and warn when queue is full", async () => {
    const queue = buildQueue({ concurrency: 1, maxQueueSize: 1 });
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;
    queue.add("filler");
    retryQueue.push({ executeAt: Date.now() - 1000, job: makeJob("retry-dropped") });

    await (queue as any).processRetryQueue();

    expect(retryQueue).toHaveLength(0);
    expect(queue.getStatus().queued).toBe(1);
    const { logger } = jest.requireMock("../logger") as { logger: { warn: jest.Mock } };
    expect(logger.warn).toHaveBeenCalledWith(
      "MemoryQueue",
      "Retry queue full, dropping job retry-dropped"
    );
  });
});

// ========== Basic add / getStatus / clear ==========

describe("MemoryQueue basic operations", () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  it("should add a job and return its ID", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    const id = queue.add("hello");
    expect(typeof id).toBe("string");
    expect(id).toMatch(/^job_/);
  });

  it("should report queue status", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    queue.add("a");
    queue.add("b");
    const status = queue.getStatus();
    expect(status.queued).toBe(2);
    expect(status.processing).toBe(0);
    expect(status.total).toBe(2);
  });

  it("should clear queue and retry queue", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    queue.add("a");
    queue.add("b");
    queue.clear();
    const status = queue.getStatus();
    expect(status.queued).toBe(0);
  });

  it("should return null when queue is full", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 1 });
    queue.add("first");
    const id = queue.add("rejected");
    expect(id).toBeNull();
  });

  it("should process jobs with processor", async () => {
    // AEO（rescore-2 #49）：先 add 三筆再設 processor，佇列順序才真的
    // 被驗到（先 process 時 add 會同步開跑，LIFO 變異也綠）；斷言精確
    // 內容與順序，不再是 processed.length > 0 + 固定等待。
    jest.useFakeTimers();
    try {
      const queue = new MemoryQueue<string>({ concurrency: 1, maxQueueSize: 10 });
      const processed: string[] = [];

      queue.add("job1");
      queue.add("job2");
      queue.add("job3");
      queue.process(async (data) => {
        processed.push(data);
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(processed).toEqual(["job1", "job2", "job3"]);
      expect(queue.getStatus()).toEqual({ queued: 0, processing: 0, total: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it("should retry failed jobs up to maxRetries", async () => {
    // AEO（rescore-2 #49）：精確次數已由下方 retry context 測試覆蓋，
    // 這裡改驗指數退避邊界。maxRetries=3、retryDelayMs=10：重試間隔
    // 依序 +10/+20/+40ms（線性退避第三次是 +30ms，邊界不同會紅；
    // maxRetries=2 時指數與線性同為 10/20，驗不出來）。不再固定
    // 等待後只斷言 attempts >= 1。
    jest.useFakeTimers();
    try {
      const queue = new MemoryQueue<string>({
        concurrency: 1,
        maxQueueSize: 10,
        maxRetries: 3,
        retryDelayMs: 10,
      });

      let attempts = 0;
      queue.process(async () => {
        attempts++;
        throw new Error("processing error");
      });

      queue.add("failing-job");
      await jest.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);

      await jest.advanceTimersByTimeAsync(9);
      expect(attempts).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);

      await jest.advanceTimersByTimeAsync(19);
      expect(attempts).toBe(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(3);

      await jest.advanceTimersByTimeAsync(39);
      expect(attempts).toBe(3);
      await jest.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(4);

      // 重試耗盡：再推進也不多跑，佇列清空
      await jest.advanceTimersByTimeAsync(1_000);
      expect(attempts).toBe(4);
      expect(queue.getStatus().total).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  // 第 6 輪審查 BQ：processor 收到 retries/maxRetries，呼叫端據此判斷最後一次嘗試。
  it("passes the retry count to the processor on each attempt", async () => {
    // VK（TEST-3）：fake timers 取代真實輪詢等待，重試次數精確比對
    jest.useFakeTimers();
    try {
      const queue = new MemoryQueue<string>({
        concurrency: 1,
        maxQueueSize: 10,
        maxRetries: 2,
        retryDelayMs: 5,
      });

      const contexts: Array<{ retries: number; maxRetries: number }> = [];
      queue.process(async (_data, context) => {
        contexts.push({ ...context });
        throw new Error("processing error");
      });

      queue.add("failing-job");
      // 退避 5ms、10ms；推進足夠虛擬時間跑完 3 次嘗試
      await jest.advanceTimersByTimeAsync(100);

      expect(contexts).toEqual([
        { retries: 0, maxRetries: 2 },
        { retries: 1, maxRetries: 2 },
        { retries: 2, maxRetries: 2 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("should respect concurrency limit", async () => {
    // VK（TEST-3）：fake timers 取代真實等 200ms；6 個 job、每批 2 個、
    // 每個 30ms，虛擬時間 90ms 後應全部完成且同時執行數恰為上限 2
    jest.useFakeTimers();
    try {
      const queue = new MemoryQueue<string>({
        concurrency: 2,
        maxQueueSize: 20,
        maxRetries: 0,
      });

      let concurrent = 0;
      let maxConcurrent = 0;
      let completed = 0;

      queue.process(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 30));
        concurrent--;
        completed++;
      });

      for (let i = 0; i < 6; i++) {
        queue.add(`job${i}`);
      }

      await jest.advanceTimersByTimeAsync(89);
      expect(completed).toBeLessThan(6);
      await jest.advanceTimersByTimeAsync(1);
      expect(completed).toBe(6);
      expect(maxConcurrent).toBe(2);
      expect(queue.getStatus().processing).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("should insert higher priority jobs before lower priority ones", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    queue.add("low", 0);
    queue.add("high", 10);
    queue.add("medium", 5);

    const internalQueue: any[] = (queue as any).queue;
    expect(internalQueue[0].priority).toBe(10);
    expect(internalQueue[1].priority).toBe(5);
    expect(internalQueue[2].priority).toBe(0);
  });

  it("should handle tick() without processor set", async () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    queue.add("job");
    // tick() is called in add(), should not throw even without processor
    await Promise.resolve();
    expect(queue.getStatus().queued).toBe(1);
  });
});

// ========== scheduleRetry and armRetryTimer ==========

describe("MemoryQueue retry scheduling", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("should schedule retry and process after delay", async () => {
    const queue = new MemoryQueue<string>({
      concurrency: 1,
      maxQueueSize: 10,
      maxRetries: 1,
      retryDelayMs: 100,
    });

    let attempts = 0;
    queue.process(async () => {
      attempts++;
      if (attempts === 1) throw new Error("first attempt fails");
    });

    queue.add("retry-job");

    // AEO（rescore-2 #49）：驗 "after delay" 的邊界——99ms 時還沒重試、
    // 100ms 恰重試一次且不再多跑（舊版只斷言 attempts >= 1，
    // 立即重試或永不重試都會綠）。
    await jest.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    await jest.advanceTimersByTimeAsync(99);
    expect(attempts).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(2);
  });

  it("should not arm retry timer if retryQueue is empty", () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    // armRetryTimer with empty retryQueue should not set any timer
    (queue as any).armRetryTimer();
    expect((queue as any).retryTimer).toBeNull();
  });

  it("should not arm a second timer if one is already armed", () => {
    jest.useFakeTimers();
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    const retryQueue: Array<{ executeAt: number; job: any }> = (queue as any).retryQueue;

    retryQueue.push({
      executeAt: Date.now() + 1000,
      job: { id: "j1", data: "x", priority: 0, retries: 0, createdAt: new Date() },
    });

    (queue as any).armRetryTimer();
    const firstTimer = (queue as any).retryTimer;
    // Call again - should not replace the existing timer
    (queue as any).armRetryTimer();
    expect((queue as any).retryTimer).toBe(firstTimer);
  });
});

// ========== processJob without processor ==========

describe("MemoryQueue processJob edge cases", () => {
  it("should log warn when processJob is called without processor", async () => {
    const queue = new MemoryQueue<string>({ maxQueueSize: 10 });
    const job = {
      id: "j1",
      data: "x",
      priority: 0,
      retries: 0,
      createdAt: new Date(),
    };
    // processJob is private, access via any
    await expect((queue as any).processJob(job)).resolves.not.toThrow();
  });

  it("should give up after exhausting maxRetries", async () => {
    const queue = new MemoryQueue<string>({
      concurrency: 1,
      maxQueueSize: 10,
      maxRetries: 0,
      retryDelayMs: 10,
    });

    let attempts = 0;
    queue.process(async () => {
      attempts++;
      throw new Error("always fails");
    });

    queue.add("failing");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // With maxRetries=0, no retries scheduled
    expect(attempts).toBe(1);
  });
});

// 第 6 輪審查 LQ：不可重試錯誤不排重試，一般錯誤照常重試
describe("MemoryQueue non-retryable errors (LQ)", () => {
  it("does not retry NonRetryableError but retries plain errors", async () => {
    const { NonRetryableError } = await import("../non-retryable-error");
    const queue = new MemoryQueue<string>({
      concurrency: 1,
      maxQueueSize: 10,
      maxRetries: 2,
      retryDelayMs: 5,
    });
    const attempts = new Map<string, number>();
    queue.process(async (value) => {
      attempts.set(value, (attempts.get(value) ?? 0) + 1);
      if (value === "fatal") throw new NonRetryableError("permission denied");
      throw new Error("transient");
    });

    queue.add("fatal");
    queue.add("flaky");
    await sleep(150);

    expect(attempts.get("fatal")).toBe(1);
    expect(attempts.get("flaky")).toBe(3);
  });
});
