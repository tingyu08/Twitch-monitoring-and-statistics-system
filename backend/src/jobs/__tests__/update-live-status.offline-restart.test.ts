/**
 * 第 6 輪審查 XM：重啟後 stream.offline 抑制（XG 殘餘）。
 *
 * XG 以 startedAt 抑制重啟前已開台的 stream.online；下播無下播時間，
 * 停機期間已下播、DB 仍 isLive=true 者首掃會爆下播 toast。共識方案：
 * 前一場 currentStreamStartedAt <= 模組載入時間，且本程序未曾從 Helix
 * 看到該頻道在線（lastObservedLiveAt），才抑制；看到在線（不論
 * metadata 是否變動、DB 寫入是否成功、場次是否載入後才開）之後的
 * 下播在觀察間隔 15 分鐘內照常通知（XP 延長間隔抑制見 observation-gap 檔）。抑制不 seed 共用防抖、不 broadcast（前端
 * stream.offline 不看 notify），DB 寫入與快取失效照常。
 *
 * 本檔保證全新模組（Jest 每檔獨立 module registry）；lastObservedLiveAt
 * 是模組狀態且無 reset，故每個 it 用不重用的 channel id。startedAt
 * 一律相對 MODULE_LOADED_AT_MS 構造；寬限期（3 分鐘）相關案例以
 * jest.spyOn(Date, "now") 固定時間，不靠真實時序。
 */

// ── Mocks（比照 first-run 測試檔；constants/job-status/tracker 用真的）──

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

// ── Imports (after jest.mock)
import {
  MODULE_LOADED_AT_MS,
  shouldSuppressStaleOffline,
  updateLiveStatusFn,
} from "../update-live-status.job";
import { isConnectionReady, prisma } from "../../db/prisma";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { cacheManager } from "../../utils/cache-manager";
import { memoryMonitor } from "../../utils/memory-monitor";
import {
  resetStreamTransitionTracker,
  streamOfflineLastEmittedAt,
} from "../../utils/stream-transition-tracker";
import { webSocketGateway } from "../../services/websocket.gateway";

const HOUR = 60 * 60 * 1000;
const preLoadStart = new Date(MODULE_LOADED_AT_MS - HOUR);

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    twitchChannelId: `tw-${id}`,
    channelName: `name-${id}`,
    isLive: true,
    lastLiveCheckAt: new Date(MODULE_LOADED_AT_MS - HOUR),
    currentViewerCount: 100,
    currentTitle: "Title",
    currentGameName: "Game",
    currentStreamStartedAt: preLoadStart,
    ...overrides,
  };
}

function stream(id: string, overrides: Record<string, unknown> = {}) {
  return {
    userId: `tw-${id}`,
    viewerCount: 100,
    title: "Title",
    gameName: "Game",
    startedAt: preLoadStart,
    ...overrides,
  };
}

let pendingStreams: { userId: string }[] = [];
async function runOnce(rows: unknown[], streams: { userId: string }[]) {
  (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(rows);
  pendingStreams = streams;
  await updateLiveStatusFn();
}

function emittedFor(event: string, channelId: string) {
  return (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.calls.filter(
    (c) => c[0] === event && (c[1] as { channelId?: string }).channelId === channelId
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  resetStreamTransitionTracker();
  pendingStreams = [];
  (isConnectionReady as jest.Mock).mockReturnValue(true);
  (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
  (memoryMonitor.isOverLimit as jest.Mock).mockReturnValue(false);
  (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
  (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 1 } }]);
  (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
  (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
    pendingStreams.filter((s) => ids.includes(s.userId))
  );
});

describe("updateLiveStatusFn offline restart suppression (review-r6-XM)", () => {
  it("shouldSuppressStaleOffline 邊界：<= 載入抑制，載入後/null/Invalid 不抑制", () => {
    // 等號案例整合測試會先被 3 分鐘寬限擋下，故邊界以純函式鎖定
    expect(shouldSuppressStaleOffline("xm-boundary", new Date(MODULE_LOADED_AT_MS - 1))).toBe(true);
    expect(shouldSuppressStaleOffline("xm-boundary", new Date(MODULE_LOADED_AT_MS))).toBe(true);
    expect(shouldSuppressStaleOffline("xm-boundary", new Date(MODULE_LOADED_AT_MS + 1))).toBe(
      false
    );
    expect(shouldSuppressStaleOffline("xm-boundary", null)).toBe(false);
    expect(shouldSuppressStaleOffline("xm-boundary", undefined)).toBe(false);
    expect(shouldSuppressStaleOffline("xm-boundary", new Date(Number.NaN))).toBe(false);
  });

  it("首掃多個重啟前場次全下播：只寫 DB/清快取，不推 toast、不 seed 防抖", async () => {
    const ids = ["xm-first-0", "xm-first-1", "xm-first-2"];
    await runOnce(
      ids.map((id) => row(id)),
      []
    );

    expect(prisma.$executeRaw).toHaveBeenCalled();
    const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0]);
    expect(tags).toContain("channels:live-snapshot");
    expect(tags).not.toContain("viewer:channels");
    for (const id of ids) {
      expect(tags).toContain(`channel:${id}`);
      expect(emittedFor("stream.offline", id)).toHaveLength(0);
      // 不 seed：防抖記錄語意是「已推播」，seed 會誤擋稍後 EventSub 真下播
      expect(streamOfflineLastEmittedAt.has(id)).toBe(false);
    }
  });

  it("失敗輪次不消耗抑制資格，首次成功掃描仍抑制", async () => {
    const id = "xm-fail";
    // 熔斷略過
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValueOnce(true);
    await updateLiveStatusFn();
    // DB 未就緒且預熱失敗
    (isConnectionReady as jest.Mock).mockReturnValueOnce(false);
    await updateLiveStatusFn();
    // groupBy 失敗
    (prisma.channel.groupBy as jest.Mock).mockRejectedValueOnce(new Error("DB down"));
    await updateLiveStatusFn();
    // 空清單
    (prisma.channel.groupBy as jest.Mock).mockResolvedValueOnce([]);
    await updateLiveStatusFn();
    // Helix batch 失敗整批跳過
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([row(id)]);
    mockGetStreamsByUserIdsStrict.mockRejectedValueOnce(new Error("helix down"));
    await updateLiveStatusFn();
    // DB 寫入失敗不推播、下一輪重偵測
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(new Error("write failed"));
    await runOnce([row(id)], []);
    // 記憶體超限跳過寫入
    (memoryMonitor.isOverLimit as jest.Mock).mockReturnValueOnce(true);
    await runOnce([row(id)], []);
    expect(emittedFor("stream.offline", id)).toHaveLength(0);

    // 首次成功掃描：仍抑制（資格未被失敗輪次消耗）
    await runOnce([row(id)], []);
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(emittedFor("stream.offline", id)).toHaveLength(0);
    expect(streamOfflineLastEmittedAt.has(id)).toBe(false);
  });

  it("首掃在線且資料全沒變，之後真下播照常通知", async () => {
    const id = "xm-unchanged";
    // metadata 全相同：無 liveUpdates、檢查時間也可能被節流，
    // 抑制與否只能靠 lastObservedLiveAt
    await runOnce([row(id)], [stream(id)]);
    await runOnce([row(id)], []);
    expect(emittedFor("stream.offline", id)).toHaveLength(1);
  });

  it("DB 離線、慢速組晚掃到重啟前場次（online notify:false），之後下播通知", async () => {
    const id = "xm-slow";
    // 離線頻道走慢速輪詢分組，跑滿一圈確保被掃到
    for (let i = 0; i < 5 && emittedFor("stream.online", id).length === 0; i++) {
      await runOnce([row(id, { isLive: false, currentStreamStartedAt: null })], [stream(id)]);
    }
    expect(emittedFor("stream.online", id)).toHaveLength(1);
    expect(emittedFor("stream.online", id)[0][1]).toEqual(
      expect.objectContaining({ notify: false })
    );

    await runOnce([row(id)], []);
    expect(emittedFor("stream.offline", id)).toHaveLength(1);
  });

  it("看到在線但 metadata 寫入失敗，之後下播仍通知", async () => {
    const id = "xm-writefail";
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(new Error("write failed"));
    await runOnce([row(id)], [stream(id, { viewerCount: 999 })]);
    await runOnce([row(id)], []);
    expect(emittedFor("stream.offline", id)).toHaveLength(1);
  });

  it("DB 舊場、Helix 載入後新場寫入失敗後下播，不被舊場誤殺", async () => {
    const id = "xm-newsession";
    const newStart = new Date(MODULE_LOADED_AT_MS + 60 * 1000);
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(new Error("write failed"));
    // DB previousStartedAt 仍是重啟前舊場，Helix 已是載入後新場；
    // Set 加入不以 startedAt 過濾，否則新場下播被抑制
    await runOnce([row(id)], [stream(id, { startedAt: newStart })]);
    await runOnce([row(id)], []);
    expect(emittedFor("stream.offline", id)).toHaveLength(1);
  });

  it("載入後開台、Helix 從未看到，過寬限後下播通知", async () => {
    const id = "xm-postload";
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(MODULE_LOADED_AT_MS + 10 * 60 * 1000);
    try {
      await runOnce(
        [row(id, { currentStreamStartedAt: new Date(MODULE_LOADED_AT_MS + 1000) })],
        []
      );
    } finally {
      nowSpy.mockRestore();
    }
    expect(emittedFor("stream.offline", id)).toHaveLength(1);
  });

  it("寬限跳過且檢查時間已寫新，過寬限後仍抑制（不靠 lastLiveCheckAt）", async () => {
    const id = "xm-grace";
    const startedAt = new Date(MODULE_LOADED_AT_MS - 60 * 1000);
    // 首掃在寬限內：轉換被跳過，但檢查時間可能被寫成載入後時間；
    // 若抑制靠 lastLiveCheckAt，這裡就會漏抑制
    let nowSpy = jest.spyOn(Date, "now").mockReturnValue(MODULE_LOADED_AT_MS + 60 * 1000);
    try {
      await runOnce([row(id, { currentStreamStartedAt: startedAt })], []);
    } finally {
      nowSpy.mockRestore();
    }
    expect(emittedFor("stream.offline", id)).toHaveLength(0);
    (prisma.$executeRaw as jest.Mock).mockClear();

    nowSpy = jest.spyOn(Date, "now").mockReturnValue(MODULE_LOADED_AT_MS + 10 * 60 * 1000);
    try {
      await runOnce(
        [
          row(id, {
            currentStreamStartedAt: startedAt,
            lastLiveCheckAt: new Date(MODULE_LOADED_AT_MS + 60 * 1000),
          }),
        ],
        []
      );
    } finally {
      nowSpy.mockRestore();
    }
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(emittedFor("stream.offline", id)).toHaveLength(0);
  });

  it("previousStartedAt 為 null/Invalid 不抑制，照常通知", async () => {
    await runOnce([row("xm-null", { currentStreamStartedAt: null })], []);
    expect(emittedFor("stream.offline", "xm-null")).toHaveLength(1);
    await runOnce([row("xm-invalid", { currentStreamStartedAt: new Date(Number.NaN) })], []);
    expect(emittedFor("stream.offline", "xm-invalid")).toHaveLength(1);
  });
});
