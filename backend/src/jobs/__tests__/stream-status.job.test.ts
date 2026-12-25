import { StreamStatusJob } from "../stream-status.job";
import { prisma } from "../../db/prisma";
import { unifiedTwitchService } from "../../services/unified-twitch.service";
import { chatListenerManager } from "../../services/chat-listener-manager";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { cacheManager } from "../../utils/cache-manager";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

jest.mock("node-cron", () => ({
  __esModule: true,
  default: {
    schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn(), destroy: jest.fn() })),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    // 第 6 輪審查 EU：createStreamSession 改 interactive transaction
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const { prisma: mockPrisma } = jest.requireMock("../../db/prisma") as {
        prisma: unknown;
      };
      return fn(mockPrisma);
    }),
    channel: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    streamSession: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    streamMetric: {
      create: jest.fn(),
      aggregate: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}));

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: {
    getStreamsByUserIds: jest.fn().mockResolvedValue([]),
    getStreamsByUserIdsStrict: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock("../../utils/memory-monitor", () => ({
  memoryMonitor: {
    isOverLimit: jest.fn().mockReturnValue(false),
    isNearLimit: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn(async (_k: string, op: () => Promise<unknown>) => op()),
}));
jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: { stopListening: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn().mockReturnValue("job"),
}));
jest.mock("../../constants", () => ({
  WriteGuardKeys: {
    STREAM_SESSION_CREATE: "a",
    STREAM_SESSION_UPDATE: "b",
    STREAM_SESSION_END: "c",
  },
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

describe("StreamStatusJob resilience", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null); // UP
    (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.streamSession.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.streamSession.create as jest.Mock).mockResolvedValue({ id: "session-1" });
    (prisma.streamSession.update as jest.Mock).mockResolvedValue({ id: "session-1" });
    (prisma.streamSession.updateMany as jest.Mock).mockResolvedValue({ count: 1 }); // TH
    (prisma.streamMetric.create as jest.Mock).mockResolvedValue({});
    (prisma.streamMetric.aggregate as jest.Mock).mockResolvedValue({ _avg: { viewerCount: null } });
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);
  });

  it("skips execution when circuit breaker is active", async () => {
    const job = new StreamStatusJob();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    const result = await job.execute();

    expect(result).toEqual({
      checked: 0,
      online: 0,
      offline: 0,
      newSessions: 0,
      reopenedSessions: 0,
      endedSessions: 0,
      skipped: 0,
      degraded: false,
    });
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
    // WV：熔斷跳過不記錄，保留 unknown
    expect(jobEntry("stream-status")?.lastOutcome).toBe("unknown");
  });

  it("marks result degraded when skipped for memory pressure (review-r6-BZ)", async () => {
    const { memoryMonitor } = jest.requireMock("../../utils/memory-monitor");
    (memoryMonitor.isOverLimit as jest.Mock).mockReturnValueOnce(true);
    const job = new StreamStatusJob();

    const result = await job.execute();

    expect(result.degraded).toBe(true);
    expect(result.checked).toBe(0);
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
    // WV：整輪沒跑記 failure，不停在舊 success
    expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("stream-status")?.lastError?.code).toBe("MEMORY_LIMIT");
  });

  it("reuses recent channel snapshots before calling Twitch API", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date("2026-03-11T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: true,
        lastLiveCheckAt: new Date(),
        currentViewerCount: 42,
        currentTitle: "Live now",
        currentGameName: "Game",
        currentStreamStartedAt: startedAt,
      },
    ]);

    await job.execute();

    expect(unifiedTwitchService.getStreamsByUserIdsStrict).not.toHaveBeenCalled();
    expect(prisma.streamSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          channelId: "c1",
          title: "Live now",
          category: "Game",
          avgViewers: 42,
          peakViewers: 42,
          startedAt,
        }),
      })
    );
  });

  it("keeps empty category for uncategorized streams instead of Just Chatting (UY)", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date("2026-03-11T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: true,
        lastLiveCheckAt: new Date(),
        currentViewerCount: 42,
        currentTitle: "Live now",
        currentGameName: "",
        currentStreamStartedAt: startedAt,
      },
    ]);

    await job.execute();

    expect(prisma.streamSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ channelId: "c1", category: "" }),
      })
    );
  });

  it("reopens same startedAt session across id sources without peak regression (BD)", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date("2026-03-11T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: false,
        lastLiveCheckAt: null,
        currentViewerCount: 0,
        currentTitle: "",
        currentGameName: "",
        currentStreamStartedAt: null,
      },
    ]);
    // 既有 session 由快照合成 id 建立、已結束、歷史峰值 500。
    (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
      id: "session-old",
      twitchStreamId: `channel:c1:${startedAt.toISOString()}`,
      peakViewers: 500,
    });
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
      {
        id: "222", // Helix 真實 stream id 為純數字（BR）
        userId: "t1",
        userName: "demo",
        title: "Live again",
        gameName: "Game",
        viewerCount: 42,
        startedAt,
      },
    ]);

    await job.execute();

    expect(prisma.streamSession.create).not.toHaveBeenCalled();
    expect(prisma.streamSession.update).toHaveBeenCalledWith({
      where: { id: "session-old" },
      data: expect.objectContaining({
        twitchStreamId: "222",
        peakViewers: 500,
        endedAt: null,
        durationSeconds: null,
      }),
    });
  });

  it("skips channels whose batch query fails instead of ending their sessions", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date("2026-03-11T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: true,
        lastLiveCheckAt: null,
        currentViewerCount: 10,
        currentTitle: "Old",
        currentGameName: "Game",
        currentStreamStartedAt: startedAt,
      },
    ]);
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        id: "s1",
        channelId: "c1",
        startedAt,
        avgViewers: 10,
        peakViewers: 10,
        title: "Old",
        category: "Game",
      },
    ]);
    // 首次與重試都失敗：該批頻道必須被跳過，而不是當成離線
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockRejectedValue(
      new Error("twitch api down")
    );

    const result = await job.execute();

    expect(result.skipped).toBe(1);
    expect(result.degraded).toBe(true);
    // WV：Helix 全掛（無 fresh 成功）整輪 failure，不可假成功
    expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("stream-status")?.lastFailed).toBe(1);
    expect(result.endedSessions).toBe(0);
    expect(result.offline).toBe(0);
    expect(prisma.streamSession.update).not.toHaveBeenCalled();
    expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
  });

  it("retries a failed batch once before skipping it", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date("2026-03-11T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: false,
        lastLiveCheckAt: null,
        currentViewerCount: 0,
        currentTitle: "",
        currentGameName: "",
        currentStreamStartedAt: null,
      },
    ]);
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock)
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce([
        {
          id: "stream-1",
          userId: "t1",
          userName: "demo",
          title: "Live now",
          gameName: "Game",
          viewerCount: 42,
          startedAt,
        },
      ]);

    const result = await job.execute();

    expect(unifiedTwitchService.getStreamsByUserIdsStrict).toHaveBeenCalledTimes(2);
    expect(result.skipped).toBe(0);
    expect(result.newSessions).toBe(1);
    expect(result.online).toBe(1);
  });

  it("writes the true metrics average to avgViewers when ending a session (BM N3)", async () => {
    // 第 6 輪審查 BM：直播中 avgViewers 以 EMA 近似（此例現值 10），下播時改寫
    // stream_metrics 的 AVG(viewerCount)
    const job = new StreamStatusJob();
    const startedAt = new Date(Date.now() - 2 * 3600 * 1000);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: true,
        lastLiveCheckAt: null,
        currentViewerCount: 10,
        currentTitle: "Old",
        currentGameName: "Game",
        currentStreamStartedAt: startedAt,
      },
    ]);
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        id: "s1",
        channelId: "c1",
        startedAt,
        avgViewers: 10,
        peakViewers: 300,
        title: "Old",
        category: "Game",
      },
    ]);
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);
    (prisma.streamMetric.aggregate as jest.Mock).mockResolvedValue({
      _avg: { viewerCount: 150.5 },
    });

    const result = await job.execute();

    expect(result.endedSessions).toBe(1);
    // 第 6 輪審查 KB（JW regression）：session 結束清 channel tag
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channel:c1");
    expect(prisma.streamMetric.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { streamSessionId: "s1" } })
    );
    // WL：結束走 stream-session.service 條件寫入 endedAt IS NULL
    expect(prisma.streamSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", endedAt: null },
      data: {
        endedAt: expect.any(Date),
        durationSeconds: expect.any(Number),
        avgViewers: 151,
      },
    });
  });

  it("keeps the EMA avgViewers when the ended session has no metrics (BM N3)", async () => {
    const job = new StreamStatusJob();
    const startedAt = new Date(Date.now() - 3600 * 1000);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      {
        id: "c1",
        twitchChannelId: "t1",
        channelName: "demo",
        isLive: true,
        lastLiveCheckAt: null,
        currentViewerCount: 10,
        currentTitle: "Old",
        currentGameName: "Game",
        currentStreamStartedAt: startedAt,
      },
    ]);
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        id: "s1",
        channelId: "c1",
        startedAt,
        avgViewers: 10,
        peakViewers: 10,
        title: "Old",
        category: "Game",
      },
    ]);
    (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);

    await job.execute();

    const endCall = (prisma.streamSession.updateMany as jest.Mock).mock.calls.find(
      ([arg]) => arg.where.id === "s1" && arg.data.endedAt
    );
    expect(endCall).toBeDefined();
    expect(endCall![0].data).not.toHaveProperty("avgViewers");
  });

  describe("restart detection (BN)", () => {
    // 第 6 輪審查 BN：兩次輪詢間重開台不得併入舊 session
    const oldStartedAt = new Date("2026-03-11T10:00:00.000Z");
    const liveChannel = {
      id: "c1",
      twitchChannelId: "t1",
      channelName: "demo",
      isLive: true,
      lastLiveCheckAt: null,
      currentViewerCount: 10,
      currentTitle: "Old",
      currentGameName: "Game",
      currentStreamStartedAt: oldStartedAt,
    };
    const activeSession = (twitchStreamId: string | null) => ({
      id: "s1",
      channelId: "c1",
      twitchStreamId,
      startedAt: oldStartedAt,
      avgViewers: 10,
      peakViewers: 10,
      title: "Old",
      category: "Game",
    });
    const apiStream = (id: string, startedAt: Date) => ({
      id,
      userId: "t1",
      userName: "demo",
      title: "New",
      gameName: "Game",
      viewerCount: 20,
      startedAt,
    });
    const endCalls = () =>
      (prisma.streamSession.updateMany as jest.Mock).mock.calls.filter(
        ([arg]) => arg.where.id === "s1" && arg.data.endedAt
      );

    beforeEach(() => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([liveChannel]);
    });

    it("selects twitchStreamId when fetching active sessions", async () => {
      await new StreamStatusJob().execute();

      expect(prisma.streamSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ twitchStreamId: true }),
        })
      );
    });

    it("ends the old session at the new startedAt and creates a new one on restart", async () => {
      const newStartedAt = new Date("2026-03-11T13:00:00.000Z");
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", newStartedAt),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(1);
      expect(endCalls()[0][0].data).toEqual(
        expect.objectContaining({ endedAt: newStartedAt, durationSeconds: 3 * 3600 })
      );
      expect(prisma.streamSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            channelId: "c1",
            twitchStreamId: "222",
            startedAt: newStartedAt,
          }),
        })
      );
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({ endedSessions: 1, newSessions: 1, online: 1, offline: 0 })
      );
    });

    it("TI: Helix lag after EventSub restart does not end/stop listening", async () => {
      const newStartedAt = new Date(Date.now() - 30 * 1000);
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          ...liveChannel,
          currentViewerCount: null,
          currentTitle: null,
          currentGameName: null,
          currentStreamStartedAt: newStartedAt,
        },
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);
      const result = await new StreamStatusJob().execute();
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      expect(endCalls()).toHaveLength(1);
      expect(endCalls()[0][0].data.endedAt).toEqual(newStartedAt);
      expect(result).toEqual(expect.objectContaining({ online: 1, offline: 0, endedSessions: 1 }));
    });

    // UP：快照離線、佇列等待期間重開台（DB 已改直播中）不得 stopListening，
    // 舊場以新 startedAt 結束
    it("UP: restart during queue wait does not stop listening", async () => {
      const newStartedAt = new Date("2026-03-11T13:00:00.000Z");
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { ...liveChannel, isLive: false, currentStreamStartedAt: null },
      ]);
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue({
        isLive: true,
        currentStreamStartedAt: newStartedAt,
      });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);

      const result = await new StreamStatusJob().execute();

      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(endCalls()).toHaveLength(1);
      expect(endCalls()[0][0].data.endedAt).toEqual(newStartedAt);
      expect(result).toEqual(expect.objectContaining({ online: 1, offline: 0, endedSessions: 1 }));
    });

    // UP：重查與快照未變（舊場 isLive、Helix 已離線）照常結束與停監聽
    it("UP: unchanged live snapshot still ends session and stops listening", async () => {
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue({
        isLive: true,
        currentStreamStartedAt: oldStartedAt,
      });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([]);

      const result = await new StreamStatusJob().execute();

      expect(chatListenerManager.stopListening).toHaveBeenCalledWith("demo");
      expect(endCalls()).toHaveLength(1);
      expect(result).toEqual(expect.objectContaining({ online: 0, offline: 1, endedSessions: 1 }));
    });

    it("splits when both real ids differ even if startedAt is within tolerance", async () => {
      const newStartedAt = new Date(oldStartedAt.getTime() + 30 * 1000);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", newStartedAt),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(1);
      expect(prisma.streamSession.create).toHaveBeenCalledTimes(1);
      expect(result.newSessions).toBe(1);
    });

    it("does not split the same stream (same id, startedAt jitter within 60s)", async () => {
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([activeSession("111")]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("111", new Date(oldStartedAt.getTime() + 20 * 1000)),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(0);
      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      expect(prisma.streamSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "s1", endedAt: null }, // TH
          data: expect.objectContaining({ title: "New" }),
        })
      );
      expect(result).toEqual(
        expect.objectContaining({ endedSessions: 0, newSessions: 0, online: 1 })
      );
    });

    it("does not split when a synthetic-id session upgrades to a real id", async () => {
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        activeSession(`channel:c1:${oldStartedAt.toISOString()}`),
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", oldStartedAt),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(0);
      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({ endedSessions: 0, newSessions: 0, online: 1 })
      );
    });

    it("does not split an eventsub synthetic-id session when Helix id arrives (BR)", async () => {
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        activeSession(`eventsub_t1_${oldStartedAt.getTime()}`),
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", oldStartedAt),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(0);
      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({ endedSessions: 0, newSessions: 0, online: 1 })
      );
    });

    it("still splits a synthetic-id session when startedAt differs by more than 60s", async () => {
      const newStartedAt = new Date(oldStartedAt.getTime() + 2 * 60 * 1000);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        activeSession(`channel:c1:${oldStartedAt.toISOString()}`),
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", newStartedAt),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(endCalls()).toHaveLength(1);
      expect(endCalls()[0][0].data.endedAt).toEqual(newStartedAt);
      expect(result.newSessions).toBe(1);
    });

    it("does not write sessions on restart when eventsub is the session authority", async () => {
      // 模組層常數在 import 時決定，需在隔離 registry 中以 eventsub 重新載入
      let isolatedPrisma!: typeof prisma;
      let isolatedTwitch!: typeof unifiedTwitchService;
      let IsolatedJob!: typeof StreamStatusJob;
      jest.isolateModules(() => {
        /* eslint-disable @typescript-eslint/no-require-imports */
        (
          require("../../config/session-write-authority").getSessionWriteAuthority as jest.Mock
        ).mockReturnValue("eventsub");
        isolatedPrisma = require("../../db/prisma").prisma;
        isolatedTwitch = require("../../services/unified-twitch.service").unifiedTwitchService;
        IsolatedJob = require("../stream-status.job").StreamStatusJob;
        /* eslint-enable @typescript-eslint/no-require-imports */
      });
      (isolatedPrisma.channel.findMany as jest.Mock).mockResolvedValue([liveChannel]);
      (isolatedPrisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        activeSession("111"),
      ]);
      (isolatedPrisma.streamSession.update as jest.Mock).mockResolvedValue({ id: "s1" });
      (isolatedPrisma.streamSession.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (isolatedPrisma.streamMetric.create as jest.Mock).mockResolvedValue({});
      (isolatedTwitch.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        apiStream("222", new Date("2026-03-11T13:00:00.000Z")),
      ]);

      const result = await new IsolatedJob().execute();

      const isolatedEndCalls = (
        isolatedPrisma.streamSession.updateMany as jest.Mock
      ).mock.calls.filter(([arg]) => arg.data.endedAt);
      expect(isolatedEndCalls).toHaveLength(0);
      expect(isolatedPrisma.streamSession.create).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({ endedSessions: 0, newSessions: 0, online: 1 })
      );
    });
  });

  // 第 6 輪審查 CK：採樣分鐘以本輪觸發時間判斷，處理途中跨分鐘不影響
  describe("metric sampling uses the run trigger time (CK)", () => {
    const startedAt = new Date("2026-03-11T09:00:00.000Z");
    const makeChannel = (n: number) => ({
      id: `c${n}`,
      twitchChannelId: `t${n}`,
      channelName: `demo${n}`,
      isLive: true,
      lastLiveCheckAt: null,
      currentViewerCount: 10,
      currentTitle: "T",
      currentGameName: "G",
      currentStreamStartedAt: startedAt,
    });
    const makeSession = (n: number) => ({
      id: `s${n}`,
      channelId: `c${n}`,
      twitchStreamId: `${n}00`,
      startedAt,
      avgViewers: 10,
      peakViewers: 10,
      title: "T",
      category: "G",
    });
    const makeStream = (n: number) => ({
      id: `${n}00`,
      userId: `t${n}`,
      userName: `demo${n}`,
      title: "T",
      gameName: "G",
      viewerCount: 10,
      startedAt,
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("samples every live channel even if processing crosses into the next minute", async () => {
      // 觸發於 10:10:20（10 的倍數，應採樣），處理中時間已跨到 10:11
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:20.000Z") });
      const ids = [1, 2, 3];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(ids.map(makeChannel));
      (prisma.streamSession.findMany as jest.Mock).mockImplementation(async () => {
        jest.setSystemTime(new Date("2026-03-11T10:11:30.000Z"));
        return ids.map(makeSession);
      });
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue(
        ids.map(makeStream)
      );

      await new StreamStatusJob().execute();

      expect(prisma.streamMetric.create).toHaveBeenCalledTimes(3);
    });

    it("does not sample when the run was triggered off the sampling minute", async () => {
      // 觸發於 10:09:55，處理中時間跨到 10:10：本輪不是採樣輪
      jest.useFakeTimers({ now: new Date("2026-03-11T10:09:55.000Z") });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([makeChannel(1)]);
      (prisma.streamSession.findMany as jest.Mock).mockImplementation(async () => {
        jest.setSystemTime(new Date("2026-03-11T10:10:05.000Z"));
        return [makeSession(1)];
      });
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        makeStream(1),
      ]);

      await new StreamStatusJob().execute();

      expect(prisma.streamMetric.create).not.toHaveBeenCalled();
    });
  });
  // ========== YD：XC 拆分殘餘缺口（排程/重入/逾時/狀態轉換） ==========

  describe("YD residual gaps", () => {
    const startedAt = new Date("2026-03-11T09:00:00.000Z");
    const makeChannel = (overrides: Record<string, unknown> = {}) => ({
      id: "c1",
      streamerId: "s1",
      twitchChannelId: "t1",
      channelName: "demo",
      isLive: false,
      lastLiveCheckAt: null,
      currentViewerCount: 0,
      currentTitle: "",
      currentGameName: "",
      currentStreamStartedAt: null,
      ...overrides,
    });
    const makeSession = (overrides: Record<string, unknown> = {}) => ({
      id: "sess1",
      channelId: "c1",
      twitchStreamId: "111",
      startedAt,
      avgViewers: 10,
      peakViewers: 10,
      title: "T",
      category: "G",
      ...overrides,
    });
    const makeStream = (overrides: Record<string, unknown> = {}) => ({
      id: "111",
      userId: "t1",
      userName: "demo",
      title: "T",
      gameName: "G",
      viewerCount: 42,
      startedAt,
      ...overrides,
    });

    afterEach(() => {
      jest.useRealTimers();
      delete process.env.STREAM_STATUS_CONCURRENCY_LIMIT;
    });

    it("start is idempotent, cron callback runs execute, stop allows restart", async () => {
      const cron = jest.requireMock("node-cron").default;
      const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
      try {
        const job = new StreamStatusJob();
        const task = job.start();
        expect(job.start()).toBe(task);
        expect(cron.schedule).toHaveBeenCalledTimes(1);

        const callback = cron.schedule.mock.calls[0][1] as () => Promise<void>;
        await callback();
        expect(prisma.channel.findMany).toHaveBeenCalledTimes(1);

        job.stop();
        expect(task.stop).toHaveBeenCalledTimes(1);
        expect(task.destroy).toHaveBeenCalledTimes(1);
        const restarted = job.start();
        expect(restarted).not.toBe(task);
        expect(cron.schedule).toHaveBeenCalledTimes(2);
        job.stop();
      } finally {
        randomSpy.mockRestore();
      }
    });

    it("re-entrant execute returns zeros without running or recording", async () => {
      let release!: (rows: unknown[]) => void;
      (prisma.channel.findMany as jest.Mock).mockReturnValueOnce(
        new Promise((res) => {
          release = res;
        })
      );
      const job = new StreamStatusJob();
      const first = job.execute();
      const second = await job.execute();

      expect(second).toEqual({
        checked: 0,
        online: 0,
        offline: 0,
        newSessions: 0,
        reopenedSessions: 0,
        endedSessions: 0,
        skipped: 0,
        degraded: false,
      });
      expect(prisma.channel.findMany).toHaveBeenCalledTimes(1);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("unknown");

      release([]);
      await expect(first).resolves.toMatchObject({ checked: 0 });
    });

    it("execute failure rethrows, records failure, and next run can proceed", async () => {
      const { recordJobFailure } = jest.requireMock("../../utils/job-circuit-breaker");
      (prisma.channel.findMany as jest.Mock).mockRejectedValueOnce(new Error("db down"));
      const job = new StreamStatusJob();

      await expect(job.execute()).rejects.toThrow("db down");
      expect(recordJobFailure).toHaveBeenCalledTimes(1);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("stream-status")?.lastFailed).toBe(1);

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      await expect(job.execute()).resolves.toMatchObject({ checked: 0 });
    });

    it("timeout mid-run skips remaining channels but finishes the in-flight one", async () => {
      process.env.STREAM_STATUS_CONCURRENCY_LIMIT = "1";
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      const fresh = (n: number) =>
        makeChannel({
          id: `c${n}`,
          twitchChannelId: `t${n}`,
          channelName: `demo${n}`,
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: 10,
          currentTitle: "T",
          currentGameName: "G",
          currentStreamStartedAt: startedAt,
        });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([fresh(1), fresh(2)]);
      (prisma.streamSession.create as jest.Mock).mockImplementation(async () => {
        jest.advanceTimersByTime(4 * 60 * 1000);
        return { id: "sess-new" };
      });

      const result = await new StreamStatusJob().execute();

      expect(result.checked).toBe(2);
      expect(result.online).toBe(1);
      // YL：warn 印已處理 1/2 與逾時跳過數，不可寫「繼續」（無續跑）
      const { logger } = jest.requireMock("../../utils/logger");
      const warnText = (logger.warn as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(warnText).toContain("已處理 1/2 個頻道");
      expect(warnText).toContain("逾時跳過 1 個");
      expect(warnText).not.toContain("繼續");
      expect(prisma.streamSession.create).toHaveBeenCalledTimes(1);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("partial");
      expect(jobEntry("stream-status")?.lastFailed).toBe(0);
    });

    it("one channel throwing counts as failure while others still process", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({ isLive: true, currentStreamStartedAt: startedAt }),
        makeChannel({ id: "c2", twitchChannelId: "t2", channelName: "demo2" }),
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([makeSession()]);
      (prisma.channel.findUnique as jest.Mock).mockRejectedValueOnce(new Error("row locked"));

      const result = await new StreamStatusJob().execute();

      expect(result.offline).toBe(1);
      expect(result.endedSessions).toBe(0);
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(jobEntry("stream-status")?.lastFailed).toBe(1);
      expect(jobEntry("stream-status")?.lastSucceeded).toBe(1);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("partial");
    });

    it("partial batch failure is not degraded and failed channel session is kept", async () => {
      const channels = Array.from({ length: 101 }, (_, i) =>
        makeChannel({
          id: `c${i + 1}`,
          twitchChannelId: `t${i + 1}`,
          channelName: `demo${i + 1}`,
          isLive: i === 100,
          currentStreamStartedAt: i === 100 ? startedAt : null,
        })
      );
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        makeSession({ id: "sess101", channelId: "c101" }),
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockImplementation(
        async (batch: string[]) => {
          if (batch.includes("t101")) throw new Error("helix down");
          return [];
        }
      );

      const result = await new StreamStatusJob().execute();

      expect(result.checked).toBe(101);
      expect(result.skipped).toBe(1);
      expect(result.degraded).toBe(false);
      expect(result.offline).toBe(100);
      expect(result.endedSessions).toBe(0);
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(jobEntry("stream-status")?.lastFailed).toBe(1);
      expect(jobEntry("stream-status")?.lastSucceeded).toBe(100);
    });

    it("aborted session creation for unmonitored channel writes nothing", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: 10,
          currentTitle: "T",
          currentGameName: "G",
          currentStreamStartedAt: startedAt,
        }),
      ]);
      (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      const result = await new StreamStatusJob().execute();

      // YL：停用中止不計 online/newSessions，進 notFound 不降級
      expect(result.online).toBe(0);
      expect(result.newSessions).toBe(0);
      expect(result.reopenedSessions).toBe(0);
      expect(jobEntry("stream-status")?.lastNotFound).toBe(1);
      expect(jobEntry("stream-status")?.lastSucceeded).toBe(0);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("success");
      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      expect(prisma.streamSession.update).not.toHaveBeenCalled();
      expect(prisma.streamMetric.create).not.toHaveBeenCalled();
      expect(cacheManager.invalidateTag).not.toHaveBeenCalled();
    });

    it("selects streamerId and invalidates both channel and streamer tags", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: 10,
          currentTitle: "T",
          currentGameName: "G",
          currentStreamStartedAt: startedAt,
        }),
      ]);

      const result = await new StreamStatusJob().execute();

      expect(result.newSessions).toBe(1);
      expect(prisma.channel.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ streamerId: true }),
        })
      );
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channel:c1");
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("streamer:s1");
    });

    it("cache invalidation failure is swallowed and does not fail the run", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: 10,
          currentTitle: "T",
          currentGameName: "G",
          currentStreamStartedAt: startedAt,
        }),
      ]);
      (cacheManager.invalidateTag as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

      const result = await new StreamStatusJob().execute();

      expect(result.online).toBe(1);
      expect(result.newSessions).toBe(1);
    });

    it.each([
      ["future lastLiveCheckAt is stale", { lastLiveCheckAt: new Date(Date.now() + 60_000) }, true],
      [
        "fresh offline snapshot skips API",
        { lastLiveCheckAt: new Date(), currentViewerCount: null },
        false,
      ],
      [
        "fresh live snapshot without viewerCount still queries API",
        {
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: null,
          currentStreamStartedAt: startedAt,
        },
        true,
      ],
    ])("%s", async (_name, overrides, expectApi) => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([makeChannel(overrides)]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        makeStream(),
      ]);

      await new StreamStatusJob().execute();

      if (expectApi) {
        expect(unifiedTwitchService.getStreamsByUserIdsStrict).toHaveBeenCalledWith(["t1"]);
      } else {
        expect(unifiedTwitchService.getStreamsByUserIdsStrict).not.toHaveBeenCalled();
      }
    });

    it("does not reopen an incompatible real-id session found by startedAt", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([makeChannel()]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        makeStream({ id: "222" }),
      ]);
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "sess-old",
        twitchStreamId: "111",
        peakViewers: 500,
      });

      await new StreamStatusJob().execute();

      expect(prisma.streamSession.update).not.toHaveBeenCalled();
      expect(prisma.streamSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ twitchStreamId: "222", peakViewers: 42 }),
        })
      );
    });

    it("synthetic stream id does not overwrite a real twitchStreamId on reopen", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({
          isLive: true,
          lastLiveCheckAt: new Date(),
          currentViewerCount: 10,
          currentTitle: "T",
          currentGameName: "G",
          currentStreamStartedAt: startedAt,
        }),
      ]);
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "sess-old",
        twitchStreamId: "999",
        peakViewers: 5,
        endedAt: new Date("2026-03-11T08:00:00.000Z"),
      });

      const result = await new StreamStatusJob().execute();

      // YL：重開舊場計 reopenedSessions，不計 newSessions
      expect(result.newSessions).toBe(0);
      expect(result.reopenedSessions).toBe(1);
      expect(result.online).toBe(1);

      expect(prisma.streamSession.create).not.toHaveBeenCalled();
      const updateArg = (prisma.streamSession.update as jest.Mock).mock.calls[0][0];
      expect(updateArg.where).toEqual({ id: "sess-old" });
      expect(updateArg.data).not.toHaveProperty("twitchStreamId");
      expect(updateArg.data.endedAt).toBeNull();
    });

    it("recheck showing restarted stream keeps session and listener", async () => {
      // 快照為舊場、重查 startedAt 已更新但與進行中 session 差在 60 秒
      // 容忍內（同一場）：不得結束 session 或停監聽
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({
          isLive: false,
          currentStreamStartedAt: new Date(startedAt.getTime() - 60 * 60 * 1000),
        }),
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([makeSession()]);
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue({
        isLive: true,
        currentStreamStartedAt: new Date(startedAt.getTime() + 30 * 1000),
      });

      const result = await new StreamStatusJob().execute();

      expect(result.online).toBe(1);
      expect(result.endedSessions).toBe(0);
      expect(result.offline).toBe(0);
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      const endCalls = (prisma.streamSession.updateMany as jest.Mock).mock.calls.filter(
        ([arg]) => arg.data.endedAt
      );
      expect(endCalls).toHaveLength(0);
    });

    it("sampled metric is not written when session update hits no row", async () => {
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([makeChannel()]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        makeSession({ title: "Old title" }),
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        makeStream(),
      ]);
      (prisma.streamSession.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      const result = await new StreamStatusJob().execute();

      expect(result.online).toBe(1);
      expect(prisma.streamSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "sess1", endedAt: null } })
      );
      expect(prisma.streamMetric.create).not.toHaveBeenCalled();
    });
  });

  // ========== YL：YD 指出疑似真 bug 逐項修復 ==========

  describe("YL counting and stuck-run fixes", () => {
    const startedAt = new Date("2026-03-11T09:00:00.000Z");
    const freshLive = (overrides: Record<string, unknown> = {}) => ({
      id: "c1",
      streamerId: "s1",
      twitchChannelId: "t1",
      channelName: "demo",
      isLive: true,
      lastLiveCheckAt: new Date(),
      currentViewerCount: 10,
      currentTitle: "T",
      currentGameName: "G",
      currentStreamStartedAt: startedAt,
      ...overrides,
    });
    const loggerMock = () => jest.requireMock("../../utils/logger").logger;

    afterEach(() => {
      jest.useRealTimers();
    });

    it("restart split with cleanup closing first counts neither ended nor online", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { ...freshLive(), lastLiveCheckAt: null },
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          id: "sess1",
          channelId: "c1",
          twitchStreamId: "111",
          startedAt,
          avgViewers: 10,
          peakViewers: 10,
          title: "T",
          category: "G",
        },
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        {
          id: "222",
          userId: "t1",
          userName: "demo",
          title: "T2",
          gameName: "G",
          viewerCount: 20,
          startedAt: new Date(startedAt.getTime() + 3 * 3600 * 1000),
        },
      ]);
      // cleanup 已先關舊場（ended=false）且已停用頻道（建 session 中止）
      (prisma.streamSession.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      const result = await new StreamStatusJob().execute();

      expect(result.endedSessions).toBe(0);
      expect(result.newSessions).toBe(0);
      expect(result.online).toBe(0);
      expect(jobEntry("stream-status")?.lastNotFound).toBe(1);
    });

    it("restart split disabled mid-way counts ended but not new or online", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { ...freshLive(), lastLiveCheckAt: null },
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          id: "sess1",
          channelId: "c1",
          twitchStreamId: "111",
          startedAt,
          avgViewers: 10,
          peakViewers: 10,
          title: "T",
          category: "G",
        },
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        {
          id: "222",
          userId: "t1",
          userName: "demo",
          title: "T2",
          gameName: "G",
          viewerCount: 20,
          startedAt: new Date(startedAt.getTime() + 3 * 3600 * 1000),
        },
      ]);
      (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      const result = await new StreamStatusJob().execute();

      expect(result.endedSessions).toBe(1);
      expect(result.newSessions).toBe(0);
      expect(result.online).toBe(0);
      expect(jobEntry("stream-status")?.lastNotFound).toBe(1);
    });

    it("already-open existing session is neither new nor reopened", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([freshLive()]);
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "sess-open",
        twitchStreamId: "999",
        peakViewers: 5,
        endedAt: null,
      });

      const result = await new StreamStatusJob().execute();

      expect(result.newSessions).toBe(0);
      expect(result.reopenedSessions).toBe(0);
      expect(result.online).toBe(1);
      const infoText = (loggerMock().info as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(infoText).not.toContain("重新開啟");
    });

    it("degraded when all stale queries fail but fresh channels still process", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          ...freshLive(),
          isLive: false,
          currentViewerCount: null,
          currentStreamStartedAt: null,
        },
        { ...freshLive(), id: "c2", twitchChannelId: "t2", lastLiveCheckAt: null },
      ]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockRejectedValue(
        new Error("helix down")
      );

      const result = await new StreamStatusJob().execute();

      expect(result.degraded).toBe(true);
      expect(result.skipped).toBe(1);
      expect(result.offline).toBe(1);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("partial");
      const errorText = (loggerMock().error as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(errorText).toContain("需補抓的 1 個頻道查詢全部失敗");
      expect(errorText).not.toContain("所有頻道");
    });

    it("timeout during last channel still completes without skip warning", async () => {
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([freshLive()]);
      (prisma.streamSession.create as jest.Mock).mockImplementation(async () => {
        jest.advanceTimersByTime(4 * 60 * 1000);
        return { id: "sess-new" };
      });

      const result = await new StreamStatusJob().execute();

      expect(result.online).toBe(1);
      expect(result.newSessions).toBe(1);
      expect(loggerMock().warn).not.toHaveBeenCalled();
      expect(jobEntry("stream-status")?.lastOutcome).toBe("success");
    });

    it("never-returning channel query times out and next run can proceed", async () => {
      jest.useFakeTimers();
      (prisma.channel.findMany as jest.Mock).mockReturnValueOnce(new Promise(() => {}));
      const job = new StreamStatusJob();

      const assertion = expect(job.execute()).rejects.toMatchObject({ name: "TimeoutError" });
      jest.advanceTimersByTime(30 * 1000);
      await assertion;

      expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("stream-status")?.lastError?.name).toBe("TimeoutError");

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      await expect(job.execute()).resolves.toMatchObject({ checked: 0 });
    });

    it("never-returning recheck counts one channel failure, keeps listener", async () => {
      jest.useFakeTimers();
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { ...freshLive(), lastLiveCheckAt: null },
      ]);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          id: "sess1",
          channelId: "c1",
          twitchStreamId: "111",
          startedAt,
          avgViewers: 10,
          peakViewers: 10,
          title: "T",
          category: "G",
        },
      ]);
      (prisma.channel.findUnique as jest.Mock).mockReturnValueOnce(new Promise(() => {}));

      const pending = new StreamStatusJob().execute();
      await jest.advanceTimersByTimeAsync(30 * 1000);
      const result = await pending;

      expect(result.offline).toBe(0);
      expect(result.endedSessions).toBe(0);
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(jobEntry("stream-status")?.lastFailed).toBe(1);
    });

    it("stuck write is reported by watchdog without releasing the run", async () => {
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([freshLive()]);
      let release!: (v: { id: string }) => void;
      (prisma.streamSession.create as jest.Mock).mockReturnValueOnce(
        new Promise((res) => {
          release = res;
        })
      );
      const job = new StreamStatusJob();
      const first = job.execute();
      // 讓第一輪跑到卡住的 create
      await jest.advanceTimersByTimeAsync(0);

      jest.advanceTimersByTime(4.5 * 60 * 1000);
      expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("stream-status")?.lastError?.code).toBe("JOB_STUCK");
      const errorText = (loggerMock().error as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(errorText).toContain("疑似卡住");

      // 不強制釋放：重入仍回全 0 且不重跑查詢
      await expect(job.execute()).resolves.toMatchObject({ checked: 0, online: 0 });
      expect(prisma.channel.findMany).toHaveBeenCalledTimes(1);

      release({ id: "sess-new" });
      await expect(first).resolves.toMatchObject({ online: 1, newSessions: 1 });
      // 只是慢：本輪自己的紀錄覆寫看門狗誤報
      expect(jobEntry("stream-status")?.lastOutcome).toBe("success");

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      await expect(job.execute()).resolves.toMatchObject({ checked: 0 });
      expect(prisma.channel.findMany).toHaveBeenCalledTimes(2);
    });

    it("watchdog does not fire after a normal run completes", async () => {
      jest.useFakeTimers();
      await new StreamStatusJob().execute();
      jest.advanceTimersByTime(10 * 60 * 1000);

      expect(jobEntry("stream-status")?.lastOutcome).toBe("success");
      expect(loggerMock().error).not.toHaveBeenCalled();
    });

    it("YR: timeout between fetch batches truncates and settles without processing", async () => {
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      // 201 個待補抓（lastLiveCheckAt=null）+ 1 個 fresh 離線；
      // 最後一個待補抓帶進行中場次，截斷後不可被結束/停監聽
      const stale = Array.from({ length: 201 }, (_, i) => ({
        ...freshLive(),
        id: `c${i + 1}`,
        twitchChannelId: `t${i + 1}`,
        channelName: `demo${i + 1}`,
        isLive: i === 200,
        lastLiveCheckAt: null,
      }));
      const fresh = {
        ...freshLive(),
        id: "c202",
        twitchChannelId: "t202",
        channelName: "demo202",
        isLive: false,
        currentStreamStartedAt: null,
      };
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([...stale, fresh]);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockImplementation(async () => {
        jest.advanceTimersByTime(4 * 60 * 1000);
        return [];
      });

      const result = await new StreamStatusJob().execute();

      // 第一批抓完已逾時，剩餘兩批不再抓
      expect(unifiedTwitchService.getStreamsByUserIdsStrict).toHaveBeenCalledTimes(1);
      expect(result.checked).toBe(202);
      expect(result.skipped).toBe(0);
      expect(result.degraded).toBe(false);
      expect(result.online).toBe(0);
      expect(result.offline).toBe(0);
      expect(result.endedSessions).toBe(0);
      // 截斷直接結算：不查 active sessions、不停監聽
      expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      const warnText = (loggerMock().warn as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(warnText).toContain("已處理 0/202 個頻道");
      expect(warnText).toContain("逾時跳過 202 個");
      expect(jobEntry("stream-status")?.lastOutcome).toBe("partial");
      expect(jobEntry("stream-status")?.lastFailed).toBe(0);
    });

    it("YR: retry abandoned when timeout hits during the wait, batch counts failed", async () => {
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      const stale = Array.from({ length: 201 }, (_, i) => ({
        ...freshLive(),
        id: `c${i + 1}`,
        twitchChannelId: `t${i + 1}`,
        channelName: `demo${i + 1}`,
        isLive: false,
        lastLiveCheckAt: null,
        currentStreamStartedAt: null,
      }));
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(stale);
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockImplementation(async () => {
        jest.advanceTimersByTime(4 * 60 * 1000);
        throw new Error("helix down");
      });

      const pending = new StreamStatusJob().execute();
      await jest.advanceTimersByTimeAsync(1000);
      const result = await pending;

      // 第一次失敗期間已逾時：不重試、剩餘批次截斷
      expect(unifiedTwitchService.getStreamsByUserIdsStrict).toHaveBeenCalledTimes(1);
      expect(result.checked).toBe(201);
      expect(result.skipped).toBe(100);
      expect(result.degraded).toBe(false);
      const warnText = (loggerMock().warn as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(warnText).toContain("已處理 0/201 個頻道");
      expect(warnText).toContain("逾時跳過 101 個");
      // failed>0 且 succeeded=0 -> failure（不是 partial）
      expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("stream-status")?.lastFailed).toBe(100);
    });

    it("YR: watchdog records failure even after a channel already processed", async () => {
      process.env.STREAM_STATUS_CONCURRENCY_LIMIT = "1";
      jest.useFakeTimers({ now: new Date("2026-03-11T10:10:00.000Z") });
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        freshLive(),
        { ...freshLive(), id: "c2", twitchChannelId: "t2", channelName: "demo2" },
      ]);
      let release!: (v: { id: string }) => void;
      (prisma.streamSession.create as jest.Mock)
        .mockResolvedValueOnce({ id: "sess-1" })
        .mockReturnValueOnce(
          new Promise((res) => {
            release = res;
          })
        );
      const job = new StreamStatusJob();
      const first = job.execute();
      // 讓第一個頻道處理完、第二個卡在 create
      await jest.advanceTimersByTimeAsync(0);
      expect(prisma.streamSession.create).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(4.5 * 60 * 1000);
      // 已處理 1 個仍須 failure（succeeded 固定 0），否則 health 不降級
      expect(jobEntry("stream-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("stream-status")?.lastSucceeded).toBe(0);
      expect(jobEntry("stream-status")?.lastError?.code).toBe("JOB_STUCK");

      release({ id: "sess-2" });
      await expect(first).resolves.toMatchObject({ online: 2, newSessions: 2 });
      expect(jobEntry("stream-status")?.lastOutcome).toBe("success");
      delete process.env.STREAM_STATUS_CONCURRENCY_LIMIT;
    });
  });
});
