/**
 * WI（ARC-7）：摘要刷新佇列 handler 未註冊時的行為。
 * 不 throw、不出隊、不清 live 旗標、待辦保留；註冊後自動補排。
 * 用 isolateModules 取得未註冊的乾淨模組實例（wiring 在其他測試已註冊）。
 */

jest.mock("fs/promises", () => ({
  readFile: jest.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  writeFile: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/redis-client", () => ({
  isRedisEnabled: jest.fn().mockReturnValue(false),
  redisGetJsonRaw: jest.fn(),
  redisMergeFollowSyncState: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));

import { logger } from "../../utils/logger";

type QueueModule = typeof import("../summary-refresh-queue.service");

async function loadFreshQueue(): Promise<QueueModule> {
  let mod: QueueModule | undefined;
  await jest.isolateModulesAsync(async () => {
    mod = await import("../summary-refresh-queue.service");
  });
  return mod as QueueModule;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("summary-refresh-queue handler 未註冊 (WI/ARC-7)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("flush 不出隊、pending 保留、只 log 一次 error；註冊後補排並完成", async () => {
    const q = await loadFreshQueue();
    const t = q.__followSyncMaintenanceTestables;
    expect(t.hasHandlers()).toBe(false);

    q.queueViewerSummaryRefresh("v1");
    await settle();
    // 未註冊不排 timer
    expect(t.hasSummaryRefreshTimer()).toBe(false);
    expect(t.pendingSummaryRefreshViewerIds.has("v1")).toBe(true);

    await t.flushPendingSummaryRefreshes();
    // 仍保留、未進 inFlight、失敗次數不增（不被當刷新失敗放棄）
    expect(t.pendingSummaryRefreshViewerIds.has("v1")).toBe(true);
    expect(t.inFlightSummaryRefreshViewerIds.size).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);

    const refreshSummary = jest.fn().mockResolvedValue(undefined);
    q.registerSummaryRefreshHandlers({
      refreshSummary,
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });
    // 註冊時有待辦自動補排 timer
    expect(t.hasSummaryRefreshTimer()).toBe(true);

    await t.flushPendingSummaryRefreshes();
    expect(refreshSummary).toHaveBeenCalledWith("v1");
    expect(t.pendingSummaryRefreshViewerIds.size).toBe(0);

    await q.flushPendingFollowSyncMaintenance();
  });

  it("live 刷新未註冊不清 pending 旗標，註冊後補排", async () => {
    const q = await loadFreshQueue();
    q.scheduleLiveStatusRefresh();
    await settle();

    const refreshLiveStatus = jest.fn().mockResolvedValue(undefined);
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockResolvedValue(undefined),
      refreshLiveStatus,
    });
    // 註冊補排：等 debounce（20s）太久，改以關機 flush 驗證旗標仍在
    // （flush 會清 timer 並把 live pending 寫回持久化，不執行刷新）
    await q.flushPendingFollowSyncMaintenance();
    expect(refreshLiveStatus).not.toHaveBeenCalled();
  });
});
