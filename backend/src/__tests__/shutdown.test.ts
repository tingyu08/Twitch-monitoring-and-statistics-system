/**
 * Tests for runGracefulShutdown .
 *
 * The shutdown sequence is tested with fakes: the order is jobs → chat →
 * HTTP close → WebSocket → drain → queues → Prisma, and a drain that hangs
 * still reaches $disconnect by the deadline.
 */
import { EventEmitter } from "events";

import {
  createGracefulShutdownTrigger,
  registerShutdownProcessHandlers,
  runGracefulShutdown,
  SHUTDOWN_DEADLINE_MS,
  SHUTDOWN_FORCE_EXIT_MS,
  type ShutdownDeps,
} from "../shutdown";

jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

function createDeps(overrides: Partial<ShutdownDeps> = {}): ShutdownDeps & {
  stopAcceptingHeartbeats: jest.Mock;
  stopAllJobs: jest.Mock;
  shutdownChat: jest.Mock;
  shutdownGateway: jest.Mock;
  drainMessages: jest.Mock;
  drainHeartbeats: jest.Mock;
  shutdownQueues: jest.Mock;
  disconnectPrisma: jest.Mock;
  httpServer: { close: jest.Mock; closeAllConnections: jest.Mock };
} {
  const httpServer = {
    close: jest.fn((callback: () => void) => callback()),
    closeAllConnections: jest.fn(),
  };
  const deps = {
    stopAcceptingHeartbeats: jest.fn(),
    stopAllJobs: jest.fn(),
    shutdownChat: jest.fn().mockResolvedValue(undefined),
    httpServer: httpServer as unknown as ShutdownDeps["httpServer"],
    shutdownGateway: jest.fn().mockResolvedValue(undefined),
    drainMessages: jest.fn().mockResolvedValue({ dropped: 0 }),
    drainHeartbeats: jest.fn().mockResolvedValue({ dropped: 0 }),
    shutdownQueues: jest.fn().mockResolvedValue(undefined),
    disconnectPrisma: jest.fn().mockResolvedValue(undefined),
  };
  Object.assign(deps, overrides);
  return deps as typeof deps & { httpServer: typeof httpServer };
}

describe("runGracefulShutdown (H4)", () => {
  it("runs steps in order: jobs → chat → gateway → drain → queues → prisma", async () => {
    const deps = createDeps();
    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 1000 });

    expect(steps.map((s) => s.step)).toEqual([
      "stop-heartbeats",
      "stop-jobs",
      "stop-chat",
      "close-websocket",
      "drain-messages",
      "drain-heartbeats",
      "shutdown-queues",
      "close-all-connections",
      "disconnect-prisma",
    ]);
    expect(steps.every((s) => s.ok)).toBe(true);

    const order = [
      deps.stopAcceptingHeartbeats.mock.invocationCallOrder[0],
      deps.stopAllJobs.mock.invocationCallOrder[0],
      deps.shutdownChat.mock.invocationCallOrder[0],
      deps.shutdownGateway.mock.invocationCallOrder[0],
      deps.drainMessages.mock.invocationCallOrder[0],
      deps.drainHeartbeats.mock.invocationCallOrder[0],
      deps.shutdownQueues.mock.invocationCallOrder[0],
      deps.disconnectPrisma.mock.invocationCallOrder[0],
    ];
    const sorted = [...order].sort((a, b) => a! - b!);
    expect(order).toEqual(sorted);
    expect(deps.httpServer.closeAllConnections).toHaveBeenCalled();
  });

  it("disconnects Prisma only after the drain resolves", async () => {
    const deps = createDeps();
    let resolveDrain!: (value: { dropped: number }) => void;
    const drainPromise = new Promise<{ dropped: number }>((resolve) => {
      resolveDrain = resolve;
    });
    deps.drainMessages.mockReturnValue(drainPromise);

    const shutdownPromise = runGracefulShutdown(deps, { deadlineMs: 5000 });
    // 讓 shutdown 跑到 drain 的 race 才斷言（每個 await 是一個 microtask）。
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(deps.disconnectPrisma).not.toHaveBeenCalled();

    resolveDrain({ dropped: 0 });
    const { steps } = await shutdownPromise;
    expect(deps.disconnectPrisma).toHaveBeenCalledTimes(1);
    expect(steps.find((s) => s.step === "drain-messages")?.ok).toBe(true);
  });

  it("still reaches $disconnect by the deadline when the drain hangs", async () => {
    const deps = createDeps();
    deps.drainMessages.mockReturnValue(new Promise(() => undefined));

    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 200 });

    expect(deps.disconnectPrisma).toHaveBeenCalledTimes(1);
    expect(steps.find((s) => s.step === "drain-messages")?.ok).toBe(false);
  });

  // 丟棄資料標 ok:false 並以 error 記錄，不再是 INFO + ok。
  it("marks the drain step failed and logs an error when data is dropped", async () => {
    const { logger } = jest.requireMock("../utils/logger") as {
      logger: { info: jest.Mock; error: jest.Mock };
    };
    logger.info.mockClear();
    logger.error.mockClear();
    const deps = createDeps();
    deps.drainMessages.mockResolvedValue({ dropped: 3 });
    deps.drainHeartbeats.mockResolvedValue({ dropped: 2 });

    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 1000 });

    const drainStep = steps.find((s) => s.step === "drain-messages");
    expect(drainStep?.ok).toBe(false);
    expect(drainStep?.detail).toContain("3");
    const heartbeatStep = steps.find((s) => s.step === "drain-heartbeats");
    expect(heartbeatStep?.ok).toBe(false);
    expect(heartbeatStep?.detail).toContain("2");
    expect(logger.error).toHaveBeenCalledWith("Server", expect.stringContaining("丟棄 3 筆訊息"));
    expect(logger.error).toHaveBeenCalledWith(
      "Server",
      expect.stringContaining("未寫入 2 筆心跳（已保留於 WAL")
    );
    expect(logger.info).not.toHaveBeenCalledWith("Server", expect.stringContaining("丟棄"));
  });

  // 步驟 2/4 卡住不得擋 drain 與 $disconnect。
  it.each([
    ["shutdownChat", "stop-chat"],
    ["shutdownGateway", "close-websocket"],
  ] as const)("still drains and disconnects when %s hangs", async (dep, step) => {
    const deps = createDeps();
    deps[dep].mockReturnValue(new Promise(() => undefined));

    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 1000 });

    expect(steps.find((s) => s.step === step)?.ok).toBe(false);
    expect(deps.drainMessages).toHaveBeenCalled();
    expect(deps.drainMessages.mock.calls[0][0]).toBeGreaterThanOrEqual(200);
    expect(deps.disconnectPrisma).toHaveBeenCalledTimes(1);
  });

  it("continues past a failing step instead of aborting the shutdown", async () => {
    const deps = createDeps();
    deps.shutdownChat.mockRejectedValue(new Error("chat disconnect failed"));

    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 1000 });

    expect(steps.find((s) => s.step === "stop-chat")?.ok).toBe(false);
    expect(deps.disconnectPrisma).toHaveBeenCalledTimes(1);
    expect(steps.find((s) => s.step === "disconnect-prisma")?.ok).toBe(true);
  });
});

// uncaughtException 關機後必須以非 0 結束。
describe("graceful shutdown exit codes (BQ)", () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  function setup(run: () => Promise<unknown> = () => Promise.resolve()) {
    const exit = jest.fn();
    const onStart = jest.fn();
    const shutdown = createGracefulShutdownTrigger({ run, exit, onStart, forceExitMs: 1000 });
    const proc = new EventEmitter();
    registerShutdownProcessHandlers(proc as unknown as NodeJS.Process, shutdown.trigger);
    return { exit, onStart, shutdown, proc };
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it.each([
    ["SIGTERM", 0],
    ["SIGINT", 0],
  ])("exits with 0 after %s", async (signal, code) => {
    const { exit, onStart, shutdown, proc } = setup();
    proc.emit(signal);
    await flush();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(shutdown.isShuttingDown()).toBe(true);
    expect(exit).toHaveBeenCalledWith(code);
  });

  it("exits with 1 after an uncaught exception and logs it", async () => {
    const { logger } = jest.requireMock("../utils/logger") as { logger: { error: jest.Mock } };
    const { exit, proc } = setup();
    const error = new Error("boom");
    proc.emit("uncaughtException", error);
    await flush();
    expect(logger.error).toHaveBeenCalledWith("Server", "未捕獲的例外", error);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("ignores later signals once shutting down (first exit code wins)", async () => {
    const { exit, proc } = setup();
    proc.emit("uncaughtException", new Error("boom"));
    proc.emit("SIGTERM");
    await flush();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  // 任一步驟失敗（含逾時）SIGTERM 也以 1 結束。
  it("exits with 1 when a shutdown step failed", async () => {
    const { exit, proc } = setup(() =>
      Promise.resolve({ steps: [{ step: "stop-chat", ok: false }] })
    );
    proc.emit("SIGTERM");
    await flush();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits with 1 when the shutdown sequence itself fails", async () => {
    const { exit, proc } = setup(() => Promise.reject(new Error("shutdown failed")));
    proc.emit("SIGTERM");
    await flush();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("force-exits with 1 when the shutdown sequence hangs", () => {
    jest.useFakeTimers();
    try {
      const { exit, proc } = setup(() => new Promise(() => undefined));
      proc.emit("SIGTERM");
      jest.advanceTimersByTime(1000);
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not shut down on unhandledRejection", async () => {
    const { exit, shutdown, proc } = setup();
    proc.emit("unhandledRejection", new Error("rejected"));
    await flush();
    expect(shutdown.isShuttingDown()).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("AET #74 關機期限與 log", () => {
  it("排水期限 < 強制退出 < Docker grace 10s", () => {
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThan(SHUTDOWN_FORCE_EXIT_MS);
    expect(SHUTDOWN_FORCE_EXIT_MS).toBeLessThan(10000);
  });

  it("disconnectPrisma 永不結束時仍在期限內回報失敗並走完", async () => {
    const deps = createDeps({
      disconnectPrisma: jest.fn(() => new Promise<void>(() => undefined)),
    });
    const started = Date.now();
    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 400 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(steps.find((s) => s.step === "disconnect-prisma")?.ok).toBe(false);
  });

  it("trigger log 全走 logger，不用 console", async () => {
    const { logger } = jest.requireMock("../utils/logger") as {
      logger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
    };
    jest.clearAllMocks();
    const exit = jest.fn();
    const shutdown = createGracefulShutdownTrigger({
      run: () => Promise.resolve({ steps: [] }),
      exit,
      forceExitMs: 1000,
    });
    shutdown.trigger("SIGTERM", 0);
    shutdown.trigger("SIGTERM", 0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.info).toHaveBeenCalledWith("Server", expect.stringContaining("開始優雅關閉"));
    expect(logger.warn).toHaveBeenCalledWith("Server", expect.stringContaining("已經在關閉中"));
    expect(logger.info).toHaveBeenCalledWith("Server", expect.stringContaining("優雅關閉完成"));
    expect(exit).toHaveBeenCalledWith(0);
  });
});
