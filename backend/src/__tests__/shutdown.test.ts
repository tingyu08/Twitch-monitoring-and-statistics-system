/**
 * Tests for runGracefulShutdown (Round 3, stage R: H4).
 *
 * The shutdown sequence is tested with fakes: the order is jobs → chat →
 * HTTP close → WebSocket → drain → queues → Prisma, and a drain that hangs
 * still reaches $disconnect by the deadline.
 */
import { runGracefulShutdown, type ShutdownDeps } from "../shutdown";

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
  return {
    stopAcceptingHeartbeats: jest.fn(),
    stopAllJobs: jest.fn(),
    shutdownChat: jest.fn().mockResolvedValue(undefined),
    httpServer: httpServer as unknown as ShutdownDeps["httpServer"],
    shutdownGateway: jest.fn().mockResolvedValue(undefined),
    drainMessages: jest.fn().mockResolvedValue({ dropped: 0 }),
    drainHeartbeats: jest.fn().mockResolvedValue({ dropped: 0 }),
    shutdownQueues: jest.fn().mockResolvedValue(undefined),
    disconnectPrisma: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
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
    const sorted = [...order].sort((a, b) => a - b);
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

  it("records the dropped count when the drain drops messages", async () => {
    const deps = createDeps();
    deps.drainMessages.mockResolvedValue({ dropped: 3 });
    deps.drainHeartbeats.mockResolvedValue({ dropped: 2 });

    const { steps } = await runGracefulShutdown(deps, { deadlineMs: 1000 });

    const drainStep = steps.find((s) => s.step === "drain-messages");
    expect(drainStep?.ok).toBe(true);
    expect(drainStep?.detail).toContain("3");
    const heartbeatStep = steps.find((s) => s.step === "drain-heartbeats");
    expect(heartbeatStep?.ok).toBe(true);
    expect(heartbeatStep?.detail).toContain("2");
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
