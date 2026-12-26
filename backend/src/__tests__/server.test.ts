/* eslint-disable @typescript-eslint/no-require-imports -- resetModules 後同步重載模組需要 require */
/**
 * server.ts 啟動編排測試。
 *
 * server.ts 載入即 listen 並在 callback 裡分階段排程背景服務，過去完全
 * 沒測試：漏呼叫 startAllJobs、prod/dev 延遲寫反、EventSub gating 壞掉
 * 都不會被發現。這支全面 mock 相依測接線本身（不抽模組，抽了就測不到
 * server 漏呼叫）；shutdown 保留真的 createGracefulShutdownTrigger，
 * isShuttingDown / onStart 才是真接線；startup-state 用真的。
 *
 * 注意動態 import：npm test 帶 --experimental-vm-modules，server.ts 裡的
 * await import() 走 ESM loader，jest.mock 攔不到（見
 * update-live-status.job.test.ts 的記錄），4 個動態 import 模組必須
 * jest.mock 與 unstable_mockModule 同時註冊、共用同一組 mock fn。
 */

export {};

const mockApp = { app: true };
const mockCreateServer = jest.fn((..._args: unknown[]): unknown => undefined);
const mockUnifiedInitialize = jest.fn();
const mockChatStart = jest.fn();
const mockChatShutdown = jest.fn();
const mockGatewayInitialize = jest.fn();
const mockGatewayShutdown = jest.fn();
const mockStartAllJobs = jest.fn((..._args: unknown[]) => true); // 回傳是否已排程
const mockStartAutoJoin = jest.fn((..._args: unknown[]) => undefined);
const mockStopAllJobs = jest.fn((..._args: unknown[]) => undefined);
const mockStartWorkers = jest.fn((..._args: unknown[]) => undefined);
const mockRegisterShutdownHandlers = jest.fn();
const mockRunGracefulShutdown = jest.fn();
const mockEventSubInitialize = jest.fn();
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const mockMemoryIsOverLimit = jest.fn();
const mockMemoryStart = jest.fn();
const mockDrainMessages = jest.fn();
const mockResumeWatchTimeTargets = jest.fn();
const mockRevenueQueueShutdown = jest.fn();
const mockDataExportQueueShutdown = jest.fn();
const mockDrainHeartbeats = jest.fn();
const mockStopAcceptingHeartbeats = jest.fn();
// 動態 import 的模組
const mockWarmupConnection = jest.fn();
const mockPrismaDisconnect = jest.fn();
const mockStreamerFindMany = jest.fn();
const mockInitRedis = jest.fn();
const mockWarmViewerCache = jest.fn();
const mockPrewarmRevenue = jest.fn();

jest.mock("http", () => ({
  __esModule: true,
  default: { createServer: (...args: unknown[]) => mockCreateServer(...args) },
}));
jest.mock("../app", () => ({ __esModule: true, default: mockApp }));
jest.mock("../services/unified-twitch.service", () => ({
  unifiedTwitchService: { initialize: (...args: unknown[]) => mockUnifiedInitialize(...args) },
}));
jest.mock("../services/chat-listener-manager", () => ({
  chatListenerManager: {
    start: (...args: unknown[]) => mockChatStart(...args),
    shutdown: (...args: unknown[]) => mockChatShutdown(...args),
  },
}));
jest.mock("../services/websocket.gateway", () => ({
  webSocketGateway: {
    initialize: (...args: unknown[]) => mockGatewayInitialize(...args),
    shutdown: (...args: unknown[]) => mockGatewayShutdown(...args),
  },
}));
jest.mock("../jobs", () => ({
  startAllJobs: (...args: unknown[]) => mockStartAllJobs(...args),
  startAutoJoinLiveChannelsJob: (...args: unknown[]) => mockStartAutoJoin(...args),
  stopAllJobs: (...args: unknown[]) => mockStopAllJobs(...args),
}));
jest.mock("../workers", () => ({
  startWorkers: (...args: unknown[]) => mockStartWorkers(...args),
}));
jest.mock("../shutdown", () => {
  const actual = jest.requireActual("../shutdown");
  return {
    ...actual,
    registerShutdownProcessHandlers: (...args: unknown[]) => mockRegisterShutdownHandlers(...args),
    runGracefulShutdown: (...args: unknown[]) => mockRunGracefulShutdown(...args),
  };
});
jest.mock("../services/twurple-eventsub.service", () => ({
  twurpleEventSubService: {
    initialize: (...args: unknown[]) => mockEventSubInitialize(...args),
  },
}));
jest.mock("../utils/logger", () => ({ logger: mockLogger }));
jest.mock("../utils/memory-monitor", () => ({
  memoryMonitor: {
    isOverLimit: (...args: unknown[]) => mockMemoryIsOverLimit(...args),
    start: (...args: unknown[]) => mockMemoryStart(...args),
  },
}));
jest.mock("../services/viewer-message.repository", () => ({
  viewerMessageRepository: {
    drainForShutdown: (...args: unknown[]) => mockDrainMessages(...args),
    // 啟動補撈 watch-time 重算待辦
    resumePersistedWatchTimeTargets: (...args: unknown[]) => mockResumeWatchTimeTargets(...args),
  },
}));
jest.mock("../utils/revenue-sync-queue", () => ({
  revenueSyncQueue: { shutdown: (...args: unknown[]) => mockRevenueQueueShutdown(...args) },
}));
jest.mock("../utils/data-export-queue", () => ({
  dataExportQueue: { shutdown: (...args: unknown[]) => mockDataExportQueueShutdown(...args) },
}));
jest.mock("../modules/extension/heartbeat-ingest.service", () => ({
  drainHeartbeatsForShutdown: (...args: unknown[]) => mockDrainHeartbeats(...args),
  initHeartbeatBufferWal: jest.fn(),
  stopAcceptingHeartbeats: (...args: unknown[]) => mockStopAcceptingHeartbeats(...args),
}));

const mockPrismaModuleFactory = () => ({
  warmupConnection: (...args: unknown[]) => mockWarmupConnection(...args),
  prisma: {
    streamer: { findMany: (...args: unknown[]) => mockStreamerFindMany(...args) },
    $disconnect: (...args: unknown[]) => mockPrismaDisconnect(...args),
  },
});
const mockRedisModuleFactory = () => ({
  initRedis: (...args: unknown[]) => mockInitRedis(...args),
});
const mockViewerServiceFactory = () => ({
  warmViewerChannelsCache: (...args: unknown[]) => mockWarmViewerCache(...args),
});
const mockRevenueServiceFactory = () => ({
  revenueService: { prewarmRevenueCache: (...args: unknown[]) => mockPrewarmRevenue(...args) },
});
jest.mock("../db/prisma", () => mockPrismaModuleFactory());
jest.mock("../utils/redis-client", () => mockRedisModuleFactory());
jest.mock("../modules/viewer/viewer.service", () => mockViewerServiceFactory());
jest.mock("../modules/streamer/revenue.service", () => mockRevenueServiceFactory());
if (typeof (jest as any).unstable_mockModule === "function") {
  (jest as any).unstable_mockModule("../db/prisma", mockPrismaModuleFactory);
  (jest as any).unstable_mockModule("../utils/redis-client", mockRedisModuleFactory);
  (jest as any).unstable_mockModule("../modules/viewer/viewer.service", mockViewerServiceFactory);
  (jest as any).unstable_mockModule(
    "../modules/streamer/revenue.service",
    mockRevenueServiceFactory
  );
}

interface LoadedServer {
  httpServer: { listen: jest.Mock; close: jest.Mock; closeAllConnections: jest.Mock };
  listenCallback: () => void;
  trigger: (signal: string, exitCode?: number) => void;
  getFailedStartupComponents: () => string[];
}

const ENV_KEYS = [
  "NODE_ENV",
  "PORT",
  "EVENTSUB_ENABLED",
  "EVENTSUB_SECRET",
  "EVENTSUB_CALLBACK_URL",
];

/** 設定 env 後 resetModules 重載 server（模組載入即接線）。 */
function loadServer(env: Record<string, string | undefined> = {}): LoadedServer {
  for (const key of ENV_KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  jest.resetModules();
  require("../server");
  const httpServer = mockCreateServer.mock.results[mockCreateServer.mock.results.length - 1]!
    .value as LoadedServer["httpServer"];
  return {
    httpServer,
    listenCallback: httpServer.listen.mock.calls[0][2] as () => void,
    trigger: mockRegisterShutdownHandlers.mock.calls[
      mockRegisterShutdownHandlers.mock.calls.length - 1
    ][1] as LoadedServer["trigger"],
    getFailedStartupComponents: require("../utils/startup-state").getFailedStartupComponents,
  };
}

/** setImmediate 不假造，用它等 async 編排推進到指定 mock 被呼叫。 */
async function flushUntil(cond: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`flushUntil timeout: ${label}`);
}

async function flushTicks(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const MIN = 60 * 1000;

describe("server 啟動編排（VZ / TEST-4）", () => {
  const savedEnv = { ...process.env };
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    exitSpy = jest
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as (code?: string | number | null) => never);
    jest.spyOn(console, "log").mockImplementation(() => undefined);

    mockCreateServer.mockImplementation(() => ({
      listen: jest.fn(),
      close: jest.fn(),
      closeAllConnections: jest.fn(),
    }));
    mockWarmupConnection.mockResolvedValue(true);
    mockInitRedis.mockResolvedValue(undefined);
    mockChatStart.mockResolvedValue(undefined);
    mockChatShutdown.mockResolvedValue(undefined);
    mockUnifiedInitialize.mockResolvedValue(undefined);
    mockEventSubInitialize.mockResolvedValue(undefined);
    mockMemoryIsOverLimit.mockReturnValue(false);
    mockStreamerFindMany.mockResolvedValue([]);
    mockWarmViewerCache.mockResolvedValue(undefined);
    mockPrewarmRevenue.mockResolvedValue(undefined);
    mockRunGracefulShutdown.mockResolvedValue({ steps: [] });
    mockDrainMessages.mockResolvedValue({ dropped: 0 });
    mockDrainHeartbeats.mockResolvedValue({ dropped: 0 });
    mockRevenueQueueShutdown.mockResolvedValue(undefined);
    mockDataExportQueueShutdown.mockResolvedValue(undefined);
    mockPrismaDisconnect.mockResolvedValue(undefined);
    mockGatewayShutdown.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  it("載入接線：createServer(app)、gateway、workers、shutdown handlers、listen", () => {
    const loaded = loadServer({ PORT: "4567" });
    expect(mockCreateServer).toHaveBeenCalledWith(mockApp);
    expect(mockGatewayInitialize).toHaveBeenCalledWith(loaded.httpServer);
    expect(mockStartWorkers).toHaveBeenCalledTimes(1);
    expect(mockRegisterShutdownHandlers).toHaveBeenCalledWith(process, expect.any(Function));
    expect(loaded.httpServer.listen).toHaveBeenCalledWith(4567, "0.0.0.0", expect.any(Function));

    loaded.listenCallback();
    // 非 production 手動啟動記憶體監控
    expect(mockMemoryStart).toHaveBeenCalledWith(60000);
  });

  it("dev 編排：warmup→redis→jobs 立即啟動，Twitch 3 秒後依序初始化", async () => {
    const loaded = loadServer();
    loaded.listenCallback();

    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    expect(mockWarmupConnection).toHaveBeenCalledWith(2, 8000);
    expect(mockWarmupConnection.mock.invocationCallOrder[0]).toBeLessThan(
      mockInitRedis.mock.invocationCallOrder[0]!
    );
    expect(mockInitRedis.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartAllJobs.mock.invocationCallOrder[0]!
    );

    expect(mockChatStart).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2999);
    expect(mockChatStart).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await flushUntil(() => mockUnifiedInitialize.mock.calls.length > 0, "unified initialize");
    // 先啟動協調器（分散式鎖心跳）才初始化 Twitch 服務
    expect(mockChatStart.mock.invocationCallOrder[0]).toBeLessThan(
      mockUnifiedInitialize.mock.invocationCallOrder[0]!
    );
    // auto-join 在 unified initialize 後由 server 顯式啟動
    // （前一測試殘留 timer 可能多觸發一次，只驗本輪有啟動且順序在後）
    expect(mockStartAutoJoin).toHaveBeenCalled();
    expect(
      mockUnifiedInitialize.mock.invocationCallOrder[
        mockUnifiedInitialize.mock.invocationCallOrder.length - 1
      ]
    ).toBeLessThan(
      mockStartAutoJoin.mock.invocationCallOrder[
        mockStartAutoJoin.mock.invocationCallOrder.length - 1
      ] as number
    );
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("prod 延遲：記憶體監控 15 秒顯式啟動，Twitch 5 秒、jobs 60 秒", async () => {
    const loaded = loadServer({ NODE_ENV: "production" });
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis");
    await flushTicks();

    // production 改由 server 顯式 start(15000)，不再 import 自動啟動
    expect(mockMemoryStart).toHaveBeenCalledWith(15000);
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    expect(mockChatStart).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(4999);
    expect(mockChatStart).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await flushUntil(() => mockChatStart.mock.calls.length > 0, "chat start");
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60 * 1000 - 5000 - 1);
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);
  });

  it("jobs memory guard：記憶體偏高每 5 分重試，降下來啟動且只啟動一次", async () => {
    mockMemoryIsOverLimit
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis");
    await flushTicks();
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5 * MIN);
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5 * MIN);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(30 * MIN);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);
  });

  it("jobs memory guard：第 12 次（首次後 55 分）強制啟動，之前不啟動", async () => {
    mockMemoryIsOverLimit.mockReturnValue(true);
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis");
    await flushTicks();

    await jest.advanceTimersByTimeAsync(55 * MIN - 1000);
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Server",
      expect.stringContaining("強制啟動定時任務")
    );

    await jest.advanceTimersByTimeAsync(30 * MIN);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);
  });

  it("warmup 回傳 false 只警告，編排照常繼續", async () => {
    mockWarmupConnection.mockResolvedValue(false);
    const loaded = loadServer();
    loaded.listenCallback();

    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Server",
      expect.stringContaining("Prisma 連線預熱失敗")
    );
    await jest.advanceTimersByTimeAsync(3000);
    await flushUntil(() => mockChatStart.mock.calls.length > 0, "chat start");
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("warmup reject 進外層 catch：標記 backgroundInit，jobs/Twitch/EventSub 都不排程", async () => {
    mockWarmupConnection.mockRejectedValue(new Error("db unreachable"));
    const loaded = loadServer({
      EVENTSUB_ENABLED: "true",
      EVENTSUB_SECRET: "s3cret",
      EVENTSUB_CALLBACK_URL: "https://example.com",
    });
    loaded.listenCallback();

    await flushUntil(
      () => loaded.getFailedStartupComponents().includes("backgroundInit"),
      "backgroundInit failure"
    );
    await jest.advanceTimersByTimeAsync(10 * MIN);
    await flushTicks();
    expect(mockInitRedis).not.toHaveBeenCalled();
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    expect(mockChatStart).not.toHaveBeenCalled();
    expect(mockEventSubInitialize).not.toHaveBeenCalled();
  });

  it("Twitch 初始化失敗標記 twitch，jobs 不受影響", async () => {
    mockUnifiedInitialize.mockRejectedValue(new Error("helix down"));
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");

    await jest.advanceTimersByTimeAsync(3000);
    await flushUntil(
      () => loaded.getFailedStartupComponents().includes("twitch"),
      "twitch failure"
    );
    expect(mockChatStart).toHaveBeenCalledTimes(1);
    expect(mockStartAllJobs).toHaveBeenCalledTimes(1);
  });

  it("EventSub env 齊全才排程：dev 10 秒初始化，失敗 5 分後重試成功", async () => {
    mockEventSubInitialize
      .mockRejectedValueOnce(new Error("callback unreachable"))
      .mockResolvedValue(undefined);
    const loaded = loadServer({
      EVENTSUB_ENABLED: "true",
      EVENTSUB_SECRET: "s3cret",
      EVENTSUB_CALLBACK_URL: "https://example.com",
    });
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");

    await jest.advanceTimersByTimeAsync(9999);
    expect(mockEventSubInitialize).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await flushUntil(
      () => loaded.getFailedStartupComponents().includes("eventsub"),
      "eventsub failure"
    );
    expect(mockEventSubInitialize).toHaveBeenCalledWith(mockApp, {
      secret: "s3cret",
      hostName: "https://example.com",
      pathPrefix: "/api/eventsub",
    });

    await jest.advanceTimersByTimeAsync(5 * MIN);
    await flushUntil(() => mockEventSubInitialize.mock.calls.length >= 2, "eventsub retry");
    await flushUntil(
      () => !loaded.getFailedStartupComponents().includes("eventsub"),
      "eventsub recovered"
    );
  });

  it("EventSub env 不齊全不排程", async () => {
    const loaded = loadServer({ EVENTSUB_ENABLED: "true", EVENTSUB_SECRET: "s3cret" });
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    await jest.advanceTimersByTimeAsync(30 * 1000);
    await flushTicks();
    expect(mockEventSubInitialize).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      "Server",
      expect.stringContaining("EventSub 未啟用")
    );
  });

  it("關機清掉 pending 啟動排程：jobs/Twitch/快取預熱都不再啟動", async () => {
    const loaded = loadServer({ NODE_ENV: "production" });
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis");
    await flushTicks();
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    loaded.trigger("SIGTERM", 0);
    await flushUntil(() => exitSpy.mock.calls.length > 0, "process exit");
    expect(exitSpy).toHaveBeenCalledWith(0);

    await jest.advanceTimersByTimeAsync(10 * MIN);
    await flushTicks();
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    expect(mockChatStart).not.toHaveBeenCalled();
    expect(mockWarmViewerCache).not.toHaveBeenCalled();
  });

  // VZ 真 bug：warmup 進行中關機，clearPendingStartupTasks 執行時後續
  // timer 還沒建立，warmup 完成後仍會排 Twitch/jobs 啟動。
  it("warmup 進行中關機，warmup 完成後不再排任何背景啟動", async () => {
    let resolveWarmup!: (value: boolean) => void;
    mockWarmupConnection.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (resolveWarmup = resolve))
    );
    const loaded = loadServer({
      EVENTSUB_ENABLED: "true",
      EVENTSUB_SECRET: "s3cret",
      EVENTSUB_CALLBACK_URL: "https://example.com",
    });
    loaded.listenCallback();
    await flushUntil(() => mockWarmupConnection.mock.calls.length > 0, "warmup pending");

    loaded.trigger("SIGTERM", 0);
    await flushUntil(() => exitSpy.mock.calls.length > 0, "process exit");

    resolveWarmup(true);
    await flushTicks();
    await jest.advanceTimersByTimeAsync(10 * MIN);
    await flushTicks();
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    expect(mockChatStart).not.toHaveBeenCalled();
    expect(mockEventSubInitialize).not.toHaveBeenCalled();
    expect(mockWarmViewerCache).not.toHaveBeenCalled();
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("shutdown run 的 deps 接到正確的模組", async () => {
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");

    loaded.trigger("SIGTERM", 0);
    await flushUntil(() => mockRunGracefulShutdown.mock.calls.length > 0, "run shutdown");
    const [deps, opts] = mockRunGracefulShutdown.mock.calls[0] as [
      Record<string, (...args: unknown[]) => unknown>,
      { deadlineMs: number },
    ];
    // 排水期限 8s < 強制退出 9.5s
    expect(opts).toEqual({ deadlineMs: 8000 });
    expect(deps.httpServer).toBe(loaded.httpServer);

    deps.stopAcceptingHeartbeats!();
    expect(mockStopAcceptingHeartbeats).toHaveBeenCalledTimes(1);
    deps.stopAllJobs!();
    expect(mockStopAllJobs).toHaveBeenCalledTimes(1);
    await deps.shutdownChat!();
    expect(mockChatShutdown).toHaveBeenCalledTimes(1);
    await deps.shutdownGateway!();
    expect(mockGatewayShutdown).toHaveBeenCalledTimes(1);
    await deps.drainMessages!(111);
    expect(mockDrainMessages).toHaveBeenCalledWith(111);
    await deps.drainHeartbeats!(222);
    expect(mockDrainHeartbeats).toHaveBeenCalledWith(222);
    await deps.shutdownQueues!();
    expect(mockRevenueQueueShutdown).toHaveBeenCalledTimes(1);
    expect(mockDataExportQueueShutdown).toHaveBeenCalledTimes(1);
    const disconnecting = deps.disconnectPrisma!() as Promise<void>;
    await flushUntil(() => mockPrismaDisconnect.mock.calls.length > 0, "prisma disconnect");
    await disconnecting;
  });

  // 啟動看門狗只標記 degraded 不中斷，晚到成功清除。
  it("backgroundInit 卡住 2 分鐘標 degraded，晚到完成清除且排程照常", async () => {
    let resolveRedis!: () => void;
    mockInitRedis.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveRedis = resolve))
    );
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis pending");

    await jest.advanceTimersByTimeAsync(2 * MIN - 1);
    expect(loaded.getFailedStartupComponents()).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(loaded.getFailedStartupComponents()).toEqual(["backgroundInit"]);
    expect(mockStartAllJobs).not.toHaveBeenCalled();

    resolveRedis();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    expect(loaded.getFailedStartupComponents()).toEqual([]);

    await jest.advanceTimersByTimeAsync(30 * MIN);
    await flushTicks();
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("twitch 初始化卡住 5 分鐘標 degraded，晚到成功清除", async () => {
    let resolveUnified!: () => void;
    mockUnifiedInitialize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveUnified = resolve))
    );
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    await jest.advanceTimersByTimeAsync(3000);
    await flushUntil(() => mockUnifiedInitialize.mock.calls.length > 0, "unified pending");

    await jest.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(loaded.getFailedStartupComponents()).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(loaded.getFailedStartupComponents()).toEqual(["twitch"]);

    resolveUnified();
    await flushUntil(() => loaded.getFailedStartupComponents().length === 0, "twitch recovered");
    await jest.advanceTimersByTimeAsync(30 * MIN);
    await flushTicks();
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("eventsub 初始化卡住 10 分鐘標 degraded（不等 markAsReady 約 26 分鐘失敗路徑）", async () => {
    let resolveEventSub!: () => void;
    mockEventSubInitialize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveEventSub = resolve))
    );
    const loaded = loadServer({
      EVENTSUB_ENABLED: "true",
      EVENTSUB_SECRET: "s3cret",
      EVENTSUB_CALLBACK_URL: "https://example.com",
    });
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    await jest.advanceTimersByTimeAsync(10 * 1000);
    await flushUntil(() => mockEventSubInitialize.mock.calls.length > 0, "eventsub pending");

    await jest.advanceTimersByTimeAsync(10 * MIN - 1);
    expect(loaded.getFailedStartupComponents()).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(loaded.getFailedStartupComponents()).toEqual(["eventsub"]);

    resolveEventSub();
    await flushUntil(() => loaded.getFailedStartupComponents().length === 0, "eventsub recovered");
    await jest.advanceTimersByTimeAsync(30 * MIN);
    await flushTicks();
    expect(loaded.getFailedStartupComponents()).toEqual([]);
    expect(mockEventSubInitialize).toHaveBeenCalledTimes(1);
  });

  it("三元件正常啟動後推進 40 分鐘仍乾淨（看門狗皆已 disarm）", async () => {
    const loaded = loadServer({
      EVENTSUB_ENABLED: "true",
      EVENTSUB_SECRET: "s3cret",
      EVENTSUB_CALLBACK_URL: "https://example.com",
    });
    loaded.listenCallback();
    await flushUntil(() => mockStartAllJobs.mock.calls.length > 0, "startAllJobs");
    await jest.advanceTimersByTimeAsync(40 * MIN);
    await flushTicks();
    expect(mockChatStart).toHaveBeenCalledTimes(1);
    expect(mockEventSubInitialize).toHaveBeenCalledTimes(1);
    expect(loaded.getFailedStartupComponents()).toEqual([]);
  });

  it("initRedis 未返回時關機：看門狗被清，推進 10 分鐘不標失敗", async () => {
    let resolveRedis!: () => void;
    mockInitRedis.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveRedis = resolve))
    );
    const loaded = loadServer();
    loaded.listenCallback();
    await flushUntil(() => mockInitRedis.mock.calls.length > 0, "initRedis pending");

    loaded.trigger("SIGTERM", 0);
    await flushUntil(() => exitSpy.mock.calls.length > 0, "process exit");

    await jest.advanceTimersByTimeAsync(10 * MIN);
    await flushTicks();
    expect(loaded.getFailedStartupComponents()).toEqual([]);

    resolveRedis();
    await flushTicks();
    expect(mockStartAllJobs).not.toHaveBeenCalled();
    expect(mockChatStart).not.toHaveBeenCalled();
  });
});
