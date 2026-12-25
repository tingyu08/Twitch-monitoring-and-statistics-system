/**
 * 第 6 輪審查 XE：熔斷略過不翻 isFirstRun + 重啟後第一輪抑制
 * stream.online 通知（notify:false）。
 *
 * isFirstRun 是模組狀態，主測試檔已被其他案例跑過、旗標早已翻掉，
 * 無法在同檔驗證；Jest 每檔獨立 module registry，本檔保證全新模組，
 * 三輪寫在同一個 it 內依序驗證，不用 isolateModules（隔離 registry
 * 會重跑 mock factory，外層 import 的 mock 控制不到隔離內的實例，
 * 且動態 import twitch-helix 走哪個 registry 不確定）。
 *
 * 誠實註記：熔斷狀態只存在行程記憶體、只有本 job 的 catch 會累計，
 * 同一輪 finally 就翻旗，正式環境「首輪就熔斷」走不到；第 1 輪是
 * 鎖住「略過不翻旗、不記成功/失敗」的契約，第 2、3 輪才是實際會
 * 發生的重啟抑制與翻旗後正常通知。
 */

// ── Mocks（比照主測試檔；constants/job-status/tracker 用真的）────────────

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn().mockReturnValue({ stop: jest.fn() }) },
  schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
  },
  isConnectionReady: jest.fn().mockReturnValue(true),
  warmupConnection: jest.fn().mockResolvedValue(false),
}));

jest.mock("../../services/websocket.gateway", () => ({
  webSocketGateway: {
    broadcastStreamStatus: jest.fn(),
    emit: jest.fn(),
    broadcast: jest.fn(),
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

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    invalidateTag: jest.fn().mockResolvedValue(0),
    invalidateByTag: jest.fn(),
  },
}));

jest.mock("../../utils/memory-monitor", () => ({
  memoryMonitor: {
    getStats: jest.fn().mockReturnValue({ heapUsedMB: 100, heapTotalMB: 512 }),
    isOverLimit: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

// job 內以 await import() 動態載入 twitch-helix：--experimental-vm-modules
// 下走 ESM loader，jest.mock 攔不到，須雙重註冊（比照主測試檔）。
const mockGetStreamsByUserIdsStrict = jest.fn();
const mockTwitchHelixModule = () => ({
  twurpleHelixService: {
    getStreamsByUserIdsStrict: (...args: unknown[]) => mockGetStreamsByUserIdsStrict(...args),
  },
});
jest.mock("../../services/twitch-helix.service", () => mockTwitchHelixModule());
if (typeof (jest as any).unstable_mockModule === "function") {
  (jest as any).unstable_mockModule("../../services/twitch-helix.service", mockTwitchHelixModule);
}

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

// ── Imports (after jest.mock) ───────────────────────────────────────────────

import { updateLiveStatusFn } from "../update-live-status.job";
import { prisma } from "../../db/prisma";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../../utils/job-circuit-breaker";
import { getJobStatusSnapshot } from "../../utils/job-status";
import { webSocketGateway } from "../../services/websocket.gateway";

describe("updateLiveStatusFn first run / circuit-breaker skip (review-r6-XE)", () => {
  it("熔斷略過不翻 isFirstRun：首輪真跑 notify:false，下一輪 notify:true", async () => {
    // 尾碼連續的 5 個 twitch id 恰涵蓋 5 個慢速輪詢組，每輪恰掃到
    // 1 個且每輪不同（不必複製 getPollGroup），也避開防抖 Map：
    // 第 2 輪被抑制的頻道已寫入防抖，第 3 輪必須是另一頻道。
    // lastLiveCheckAt 非 null，否則 firstCheck 根本不推 stream.online。
    const rows = [0, 1, 2, 3, 4].map((n) => ({
      id: `fr-${n}`,
      twitchChannelId: `tw-fr-${n}`,
      channelName: `name-${n}`,
      isLive: false,
      lastLiveCheckAt: new Date(),
      currentViewerCount: 0,
      currentTitle: null,
      currentGameName: null,
      currentStreamStartedAt: null,
    }));
    const startedAt = new Date();
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([
      { isLive: false, _count: { id: 5 } },
    ]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue(rows);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({
        userId: id,
        viewerCount: 100,
        title: "Title",
        gameName: "Game",
        startedAt,
      }))
    );

    const onlinePayloads = () =>
      (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.calls
        .filter(([event]) => event === "stream.online")
        .map(([, payload]) => payload as { channelId: string; notify: boolean });

    // 第 1 輪：熔斷略過——不查 DB、不推播、不記成功/失敗、不翻旗
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValueOnce(true);
    await updateLiveStatusFn();
    expect(prisma.channel.groupBy).not.toHaveBeenCalled();
    expect(webSocketGateway.broadcastStreamStatus).not.toHaveBeenCalled();
    expect(recordJobSuccess).not.toHaveBeenCalled();
    expect(recordJobFailure).not.toHaveBeenCalled();
    expect(
      getJobStatusSnapshot().find((j) => j.jobName === "update-live-status")?.lastOutcome
    ).toBe("unknown");

    // 第 2 輪：第一次真跑，開台只推狀態不通知（重啟抑制仍在）
    await updateLiveStatusFn();
    expect(onlinePayloads()).toEqual([expect.objectContaining({ notify: false })]);

    // 第 3 輪：旗標已翻，另一頻道開台正常通知
    await updateLiveStatusFn();
    expect(onlinePayloads()).toHaveLength(2);
    expect(onlinePayloads()[1]).toEqual(expect.objectContaining({ notify: true }));
    expect(onlinePayloads()[1].channelId).not.toBe(onlinePayloads()[0].channelId);
  });
});
