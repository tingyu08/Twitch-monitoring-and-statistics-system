/**
 * 第 6 輪審查 XE/XG：重啟後 stream.online 抑制。
 *
 * XE 原鎖「熔斷略過不翻 isFirstRun、首輪真跑 notify:false、下一輪
 * notify:true」；XG 指出該旗標仍有缺口：DB 未就緒、groupBy 失敗、
 * 空清單、processedCount=0 等沒真掃描的輪次在 finally 也翻旗，且
 * 首輪只掃一個慢速輪詢組，其他組停機期間開台的頻道後幾輪仍補發
 * 通知。XG 改以場次 startedAt 與模組載入時間（約程序啟動）判定：
 * 啟動前已開台只推狀態不通知（終身有效、不 seed 防抖），啟動後
 * 開台即使晚幾輪才掃到也照常通知。
 *
 * 本檔保證全新模組（Jest 每檔獨立 module registry），MODULE_LOADED_AT_MS
 * 即本檔 import 時的載入時間，startedAt 一律相對它構造，不靠
 * new Date() 猜時序；多輪情境寫在同一個 it 內依序驗證（slowPollIndex
 * 與防抖 Map 都是模組狀態，拆 it 會互相干擾），不用 isolateModules
 * （隔離 registry 會重跑 mock factory，外層 import 的 mock 控制不到
 * 隔離內的實例，且動態 import twitch-helix 走哪個 registry 不確定）。
 *
 * 誠實註記：熔斷狀態只存在行程記憶體、只有本 job 的 catch 會累計，
 * 正式環境「首輪就熔斷」走不到；第 1 輪是鎖住「略過不查 DB、不推
 * 播、不記成功/失敗」的契約，其餘失敗輪次與慢速組分輪掃才是實際
 * 會發生的重啟抑制缺口。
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

// ── Imports (after jest.mock)
import {
  MODULE_LOADED_AT_MS,
  isStreamStartedBeforeModuleLoad,
  updateLiveStatusFn,
} from "../update-live-status.job";
import { isConnectionReady, prisma } from "../../db/prisma";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../../utils/job-circuit-breaker";
import { getJobStatusSnapshot } from "../../utils/job-status";
import { resetStreamTransitionTracker } from "../../utils/stream-transition-tracker";
import { webSocketGateway } from "../../services/websocket.gateway";

describe("updateLiveStatusFn restart suppression by startedAt (review-r6-XG)", () => {
  it("isStreamStartedBeforeModuleLoad 邊界：<= 載入時間抑制，null/Invalid 不抑制", () => {
    expect(isStreamStartedBeforeModuleLoad(new Date(MODULE_LOADED_AT_MS - 1))).toBe(true);
    expect(isStreamStartedBeforeModuleLoad(new Date(MODULE_LOADED_AT_MS))).toBe(true);
    expect(isStreamStartedBeforeModuleLoad(new Date(MODULE_LOADED_AT_MS + 1))).toBe(false);
    expect(isStreamStartedBeforeModuleLoad(null)).toBe(false);
    expect(isStreamStartedBeforeModuleLoad(undefined)).toBe(false);
    expect(isStreamStartedBeforeModuleLoad(new Date(Number.NaN))).toBe(false);
  });

  it("失敗輪次與慢速組分輪掃都不漏抑制，啟動後真開台晚掃到仍通知", async () => {
    // 尾碼連續的 5 個 twitch id 恰涵蓋 5 個慢速輪詢組，每輪恰掃到
    // 1 個且每輪不同（不必複製 getPollGroup）；跑滿 5 輪即掃完整圈。
    // lastLiveCheckAt 非 null，否則 firstCheck 根本不推 stream.online。
    // DB mock 每輪都回 isLive:false，同一頻道每圈都會再被偵測為開台，
    // 藉此驗證抑制不靠防抖 Map、且被抑制不佔防抖額度。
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
    let streamStartedAt = new Date(MODULE_LOADED_AT_MS - 60 * 60 * 1000);
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: false, _count: { id: 5 } }]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue(rows);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({
        userId: id,
        viewerCount: 100,
        title: "Title",
        gameName: "Game",
        startedAt: streamStartedAt,
      }))
    );

    const onlinePayloads = () =>
      (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.calls
        .filter(([event]) => event === "stream.online")
        .map(([, payload]) => payload as { channelId: string; notify: boolean });
    const runRounds = async (rounds: number) => {
      for (let i = 0; i < rounds; i++) {
        await updateLiveStatusFn();
      }
    };

    // 第 1 輪：熔斷略過——不查 DB、不推播、不記成功/失敗
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValueOnce(true);
    await updateLiveStatusFn();
    expect(prisma.channel.groupBy).not.toHaveBeenCalled();
    expect(webSocketGateway.broadcastStreamStatus).not.toHaveBeenCalled();
    expect(recordJobSuccess).not.toHaveBeenCalled();
    expect(recordJobFailure).not.toHaveBeenCalled();
    expect(
      getJobStatusSnapshot().find((j) => j.jobName === "update-live-status")?.lastOutcome
    ).toBe("unknown");

    // 第 2 輪：DB 未就緒且預熱失敗——沒掃描就 return（舊旗標在此翻掉）
    (isConnectionReady as jest.Mock).mockReturnValueOnce(false);
    await updateLiveStatusFn();
    expect(prisma.channel.groupBy).not.toHaveBeenCalled();
    expect(onlinePayloads()).toHaveLength(0);
    expect(
      getJobStatusSnapshot().find((j) => j.jobName === "update-live-status")?.lastError?.code
    ).toBe("DB_NOT_READY");

    // 第 3 輪：groupBy 失敗進 catch（舊旗標在此翻掉）
    (prisma.channel.groupBy as jest.Mock).mockRejectedValueOnce(new Error("DB down"));
    await updateLiveStatusFn();
    expect(onlinePayloads()).toHaveLength(0);
    expect(recordJobFailure).toHaveBeenCalledTimes(1);

    // 第 4 輪：scannedCount=0 空清單 return（舊旗標在此翻掉）
    (prisma.channel.groupBy as jest.Mock).mockResolvedValueOnce([]);
    await updateLiveStatusFn();
    expect(onlinePayloads()).toHaveLength(0);

    // 第 5 輪：processedCount=0（空分頁；慢速組未命中走同一 return，
    // 舊旗標在此翻掉）
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([]);
    await updateLiveStatusFn();
    expect(onlinePayloads()).toHaveLength(0);

    // 之後跑滿一圈慢速組：5 個頻道都是啟動前已開台，含後幾輪才掃到
    // 的組，全部只推狀態不通知，且 5 個頻道各恰一次
    await runRounds(5);
    expect(onlinePayloads()).toHaveLength(5);
    expect(onlinePayloads().every((payload) => payload.notify === false)).toBe(true);
    expect(new Set(onlinePayloads().map((payload) => payload.channelId)).size).toBe(5);

    // 同 5 個頻道改為啟動後才開台（真重開台）：即使晚幾輪才掃到、
    // 且距上一圈被抑制不到防抖窗口，也全部照常通知——證明抑制
    // 沒有 seed 防抖 Map、也不看「是否已掃過一圈」
    streamStartedAt = new Date(MODULE_LOADED_AT_MS + 1);
    await runRounds(5);
    expect(onlinePayloads()).toHaveLength(10);
    expect(
      onlinePayloads()
        .slice(5)
        .every((payload) => payload.notify === true)
    ).toBe(true);
    expect(
      new Set(
        onlinePayloads()
          .slice(5)
          .map((payload) => payload.channelId)
      ).size
    ).toBe(5);

    // 同一場再跑一圈：共用防抖仍生效，全部 notify:false
    await runRounds(5);
    expect(onlinePayloads()).toHaveLength(15);
    expect(
      onlinePayloads()
        .slice(10)
        .every((payload) => payload.notify === false)
    ).toBe(true);

    // 清掉防抖記錄後改回啟動前開台：仍全抑制，證明抑制靠 startedAt
    // 判定本身、不是靠防抖窗口
    resetStreamTransitionTracker();
    streamStartedAt = new Date(MODULE_LOADED_AT_MS - 60 * 60 * 1000);
    await runRounds(5);
    expect(onlinePayloads()).toHaveLength(20);
    expect(
      onlinePayloads()
        .slice(15)
        .every((payload) => payload.notify === false)
    ).toBe(true);
  });
});
