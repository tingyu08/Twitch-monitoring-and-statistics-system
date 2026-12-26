/**
 * 第 6 輪審查 CC：追蹤摘要刷新失敗要放回 pending 重試（有上限），
 * 關機 flush 時進行中的 viewer id 也要寫進持久化狀態。
 */

jest.mock("fs/promises", () => ({
  readFile: jest.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  writeFile: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../db/prisma", () => ({ prisma: {} }));
jest.mock("../../services/twitch-helix.service", () => ({ twurpleHelixService: {} }));
jest.mock("../../utils/crypto.utils", () => ({ decryptToken: jest.fn((v: string) => v) }));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { delete: jest.fn(), invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock("../../utils/redis-client", () => ({
  isRedisEnabled: jest.fn().mockReturnValue(false),
  redisGetJsonRaw: jest.fn(),
}));
jest.mock("../../services/viewer-summary-refresh.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));
jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

import { rename, writeFile } from "fs/promises";

import { refreshViewerChannelSummaryForViewer } from "../../services/viewer-summary-refresh.service";
import {
  __followSyncMaintenanceTestables as t,
  flushPendingFollowSyncMaintenance,
  queueViewerSummaryRefresh,
} from "../../services/summary-refresh-queue.service";
import "../summary-refresh-wiring";

const refreshMock = refreshViewerChannelSummaryForViewer as jest.Mock;
const writeFileMock = writeFile as unknown as jest.Mock;
const renameMock = rename as unknown as jest.Mock;

function lastPersistedPendingIds(): string[] {
  const calls = writeFileMock.mock.calls;
  const payload = JSON.parse(calls[calls.length - 1][1] as string) as {
    pendingSummaryViewerIds: string[];
  };
  return payload.pendingSummaryViewerIds.sort();
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("follow-sync summary refresh maintenance", () => {
  beforeEach(async () => {
    refreshMock.mockReset().mockResolvedValue(undefined);
    // 清掉前一個測試留下的 timer 與狀態
    await flushPendingFollowSyncMaintenance();
    t.pendingSummaryRefreshViewerIds.clear();
    t.inFlightSummaryRefreshViewerIds.clear();
    writeFileMock.mockClear();
    renameMock.mockClear();
  });

  afterAll(async () => {
    await flushPendingFollowSyncMaintenance();
  });

  it("puts failed viewers back into pending, persists them and re-arms the timer", async () => {
    refreshMock.mockImplementation(async (viewerId: string) => {
      if (viewerId === "v-fail") {
        throw new Error("db down");
      }
    });
    t.pendingSummaryRefreshViewerIds.add("v-ok");
    t.pendingSummaryRefreshViewerIds.add("v-fail");

    await t.flushPendingSummaryRefreshes();

    expect(Array.from(t.pendingSummaryRefreshViewerIds)).toEqual(["v-fail"]);
    expect(t.inFlightSummaryRefreshViewerIds.size).toBe(0);
    expect(lastPersistedPendingIds()).toEqual(["v-fail"]);
    expect(t.hasSummaryRefreshTimer()).toBe(true);
    // NW：原子寫入——先寫 .tmp-<pid> 暫存檔再 rename 到狀態檔
    const lastWritePath = writeFileMock.mock.calls[
      writeFileMock.mock.calls.length - 1
    ][0] as string;
    expect(lastWritePath).toContain(".tmp-");
    expect(renameMock).toHaveBeenCalledWith(lastWritePath, expect.not.stringContaining(".tmp-"));
  });

  it("gives up after the max attempts so a permanently failing viewer is not retried forever", async () => {
    refreshMock.mockRejectedValue(new Error("always fails"));
    t.pendingSummaryRefreshViewerIds.add("v-bad");

    // 預設上限 3 次
    await t.flushPendingSummaryRefreshes();
    expect(t.pendingSummaryRefreshViewerIds.has("v-bad")).toBe(true);
    await t.flushPendingSummaryRefreshes();
    expect(t.pendingSummaryRefreshViewerIds.has("v-bad")).toBe(true);
    await t.flushPendingSummaryRefreshes();

    expect(refreshMock).toHaveBeenCalledTimes(3);
    expect(t.pendingSummaryRefreshViewerIds.has("v-bad")).toBe(false);
    expect(lastPersistedPendingIds()).toEqual([]);
  });

  it("shutdown flush writes in-flight viewer ids into the persisted state", async () => {
    let release: () => void = () => undefined;
    refreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    t.pendingSummaryRefreshViewerIds.add("v-inflight");

    const flushing = t.flushPendingSummaryRefreshes();
    await settle();
    expect(t.inFlightSummaryRefreshViewerIds.has("v-inflight")).toBe(true);
    expect(t.pendingSummaryRefreshViewerIds.size).toBe(0);

    await flushPendingFollowSyncMaintenance();
    expect(lastPersistedPendingIds()).toEqual(["v-inflight"]);

    release();
    await flushing;
    expect(t.inFlightSummaryRefreshViewerIds.size).toBe(0);
    expect(lastPersistedPendingIds()).toEqual([]);
  });

  // 第 6 輪審查 CT：上一輪 flush 未結束時，第二次觸發不重疊執行；新 pending 留待下一輪
  it("does not run overlapping flushes and re-arms the timer for viewers added meanwhile", async () => {
    let release: () => void = () => undefined;
    refreshMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    t.pendingSummaryRefreshViewerIds.add("v-first");

    const first = t.flushPendingSummaryRefreshes();
    await settle();
    expect(refreshMock).toHaveBeenCalledTimes(1);

    t.pendingSummaryRefreshViewerIds.add("v-second");
    await t.flushPendingSummaryRefreshes();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(t.pendingSummaryRefreshViewerIds.has("v-second")).toBe(true);

    release();
    await first;
    expect(t.pendingSummaryRefreshViewerIds.has("v-second")).toBe(true);
    expect(t.hasSummaryRefreshTimer()).toBe(true);

    await t.flushPendingSummaryRefreshes();
    expect(refreshMock).toHaveBeenLastCalledWith("v-second");
    expect(t.pendingSummaryRefreshViewerIds.size).toBe(0);
  });

  // 第 6 輪審查 CK：lifetime job 摘要刷新失敗的 viewer 經此排入 pending 重試
  it("queueViewerSummaryRefresh adds the viewer to pending, persists it and arms the timer", async () => {
    queueViewerSummaryRefresh("v-lifetime");
    await settle();

    expect(t.pendingSummaryRefreshViewerIds.has("v-lifetime")).toBe(true);
    expect(lastPersistedPendingIds()).toContain("v-lifetime");
    expect(t.hasSummaryRefreshTimer()).toBe(true);
  });
});
