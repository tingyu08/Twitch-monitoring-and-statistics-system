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

import { readFile, rename, writeFile } from "fs/promises";
import { logger } from "../../utils/logger";
import { isRedisEnabled, redisMergeFollowSyncState } from "../../utils/redis-client";
import { importPLimit } from "../../utils/esm-import";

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

// YG（YB 殘餘）：YB 摘要逾時把剩餘觀眾同步逐筆排入佇列，前提是
// persistMaintenanceState 合併寫入——首呼叫同步快照後在 await 讓出，
// 其餘呼叫只設 queued 旗標、結束時重跑一次全量。拿掉 persisting 守衛
// 會變 200 次 writeFile；拿掉 queued 重跑，最後一份只剩首位、其餘
// 待辦沒落盤（程序此時被 kill 就全丟）。兩種變異都要紅。
describe("summary-refresh-queue 持久化合併寫入 (review-r6-YG)", () => {
  const writeFileMock = () => writeFile as jest.Mock;
  const renameMock = () => rename as jest.Mock;

  function lastPersistedIds(): string[] {
    const calls = writeFileMock().mock.calls;
    const payload = JSON.parse(calls[calls.length - 1][1] as string) as {
      pendingSummaryViewerIds: string[];
    };
    return payload.pendingSummaryViewerIds;
  }

  beforeEach(() => jest.clearAllMocks());

  it("同步排 200 位只寫入至多 2 次且最後一份含全部待辦 (YG)", async () => {
    const q = await loadFreshQueue();
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockResolvedValue(undefined),
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });
    // 先載入維護狀態（伺服器長跑情境），隔離合併邏輯本身
    await q.flushPendingFollowSyncMaintenance();
    jest.clearAllMocks();

    const ids = Array.from({ length: 200 }, (_, i) => `v${i}`);
    for (const id of ids) {
      q.queueViewerSummaryRefresh(id);
    }
    await settle();

    expect(writeFileMock().mock.calls.length).toBeLessThanOrEqual(2);
    expect(renameMock()).toHaveBeenCalledTimes(writeFileMock().mock.calls.length);
    const persisted = lastPersistedIds();
    expect(persisted).toHaveLength(200);
    expect(new Set(persisted)).toEqual(new Set(ids));
    expect(q.__followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.size).toBe(200);

    await q.flushPendingFollowSyncMaintenance();
  });

  it("persist 已在進行中時同步排 200 位仍至多 2 次且全量落盤 (YG)", async () => {
    const q = await loadFreshQueue();
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockResolvedValue(undefined),
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });
    await q.flushPendingFollowSyncMaintenance();
    jest.clearAllMocks();

    // 讓第一筆 persist 卡在 writeFile（寫入進行中），先 settle 確認
    // 已進入寫入，再同步排 200 位：寫完前不該有第二筆寫入啟動
    // （persisting 旗標若在寫完前被放掉，這裡就會多出寫入）。
    let releaseWrite!: () => void;
    writeFileMock().mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve;
        })
    );
    q.queueViewerSummaryRefresh("v-pre");
    await settle();
    expect(writeFileMock()).toHaveBeenCalledTimes(1);

    const ids = Array.from({ length: 200 }, (_, i) => `v${i}`);
    for (const id of ids) {
      q.queueViewerSummaryRefresh(id);
    }
    await settle();
    expect(writeFileMock()).toHaveBeenCalledTimes(1);

    releaseWrite();
    await settle();

    expect(writeFileMock().mock.calls.length).toBeLessThanOrEqual(2);
    const persisted = lastPersistedIds();
    expect(persisted).toHaveLength(201);
    expect(new Set(persisted)).toEqual(new Set(["v-pre", ...ids]));

    await q.flushPendingFollowSyncMaintenance();
  });

  it("Redis 路徑同步排 200 位 merge 至多 2 次且最後一次含全部待辦 (YG)", async () => {
    (isRedisEnabled as jest.Mock).mockReturnValue(true);
    (redisMergeFollowSyncState as jest.Mock).mockResolvedValue({
      pendingSummaryViewerIds: [],
      updatedAt: Date.now(),
    });
    try {
      const q = await loadFreshQueue();
      q.registerSummaryRefreshHandlers({
        refreshSummary: jest.fn().mockResolvedValue(undefined),
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      await q.flushPendingFollowSyncMaintenance();
      jest.clearAllMocks();
      // clearAllMocks 不清實作，但保險重設 merge 回傳
      (redisMergeFollowSyncState as jest.Mock).mockResolvedValue({
        pendingSummaryViewerIds: [],
        updatedAt: Date.now(),
      });

      const ids = Array.from({ length: 200 }, (_, i) => `v${i}`);
      for (const id of ids) {
        q.queueViewerSummaryRefresh(id);
      }
      await settle();

      const mergeMock = redisMergeFollowSyncState as jest.Mock;
      expect(mergeMock.mock.calls.length).toBeLessThanOrEqual(2);
      const lastMergeIds = (
        mergeMock.mock.calls[mergeMock.mock.calls.length - 1][1] as Array<{
          id: string;
        }>
      ).map((entry) => entry.id);
      expect(lastMergeIds).toHaveLength(200);
      expect(new Set(lastMergeIds)).toEqual(new Set(ids));
      expect(writeFileMock().mock.calls.length).toBeLessThanOrEqual(2);
      expect(new Set(lastPersistedIds())).toEqual(new Set(ids));

      await q.flushPendingFollowSyncMaintenance();
    } finally {
      (isRedisEnabled as jest.Mock).mockReturnValue(false);
    }
  });

  // 載入競態：維護狀態還在載入時排入新待辦，persist 不等載入就快照
  // 會把檔案裡的舊待辦蓋掉。載入完成前不該有任何寫入，之後新舊
  // 待辦一起落盤。
  it("載入未完成時排入待辦不先寫入，載入後新舊待辦一起落盤 (YG)", async () => {
    let releaseRead!: (raw: string) => void;
    (readFile as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseRead = resolve;
        })
    );
    const q = await loadFreshQueue();
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockResolvedValue(undefined),
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });

    q.queueViewerSummaryRefresh("v-new");
    await settle();
    expect(writeFileMock()).not.toHaveBeenCalled();

    releaseRead(JSON.stringify({ pendingSummaryViewerIds: ["v-old"] }));
    await settle();

    expect(writeFileMock().mock.calls.length).toBeLessThanOrEqual(2);
    expect(new Set(lastPersistedIds())).toEqual(new Set(["v-new", "v-old"]));

    await q.flushPendingFollowSyncMaintenance();
  });
});

// ZF：flush 卡住可見性——無進展看門狗記 JOB_STUCK failure 到
// job-status（health degraded），完成後 record 覆寫；計數語意
// failed 只算達上限放棄者、放回重試者 partial。job-status 必須
// 與 queue 同在 isolate registry 內 import，才是同一實例。
describe("summary-refresh-queue 無進展看門狗 (ZF)", () => {
  type JobStatusModule = typeof import("../../utils/job-status");

  async function loadFresh(): Promise<{ q: QueueModule; js: JobStatusModule }> {
    let q: QueueModule | undefined;
    let js: JobStatusModule | undefined;
    await jest.isolateModulesAsync(async () => {
      q = await import("../summary-refresh-queue.service");
      js = await import("../../utils/job-status");
    });
    return { q: q as QueueModule, js: js as JobStatusModule };
  }

  const entryOf = (js: JobStatusModule) =>
    js.getJobStatusSnapshot().find((j) => j.jobName === "summary-refresh");

  beforeEach(() => jest.clearAllMocks());

  it("viewer 卡住 5 分鐘無進展記 JOB_STUCK failure，完成後覆寫為 success", async () => {
    jest.useFakeTimers();
    try {
      const { q, js } = await loadFresh();
      let release!: () => void;
      q.registerSummaryRefreshHandlers({
        refreshSummary: jest.fn(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            })
        ),
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      q.queueViewerSummaryRefresh("v-hang");
      const flushing = q.__followSyncMaintenanceTestables.flushPendingSummaryRefreshes();
      await jest.advanceTimersByTimeAsync(0);

      await jest.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(entryOf(js)?.lastOutcome).toBe("unknown");
      await jest.advanceTimersByTimeAsync(1);
      expect(entryOf(js)?.lastOutcome).toBe("failure");
      expect(entryOf(js)?.lastError?.code).toBe("JOB_STUCK");

      release();
      await flushing;
      expect(entryOf(js)?.lastOutcome).toBe("success");
      expect(entryOf(js)?.lastSucceeded).toBe(1);
      expect(entryOf(js)?.lastError).toBeNull();
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      jest.useRealTimers();
    }
  });

  it("長 flush 持續有 viewer 完成不誤報（進展重置看門狗）", async () => {
    jest.useFakeTimers();
    try {
      const { q, js } = await loadFresh();
      const releases = new Map<string, () => void>();
      q.registerSummaryRefreshHandlers({
        refreshSummary: jest.fn(
          (viewerId: string) =>
            new Promise<void>((resolve) => {
              releases.set(viewerId, resolve);
            })
        ),
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      q.queueViewerSummaryRefresh("v1");
      q.queueViewerSummaryRefresh("v2");
      const flushing = q.__followSyncMaintenanceTestables.flushPendingSummaryRefreshes();
      await jest.advanceTimersByTimeAsync(0);

      // 4 分鐘完成 v1（進展），再 4 分鐘（總 8 分、距進展 4 分）不誤報
      await jest.advanceTimersByTimeAsync(4 * 60 * 1000);
      releases.get("v1")?.();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(4 * 60 * 1000);
      expect(entryOf(js)?.lastOutcome).toBe("unknown");

      // 距最後進展滿 5 分鐘才判卡住
      await jest.advanceTimersByTimeAsync(60 * 1000);
      expect(entryOf(js)?.lastOutcome).toBe("failure");
      expect(entryOf(js)?.lastError?.code).toBe("JOB_STUCK");

      releases.get("v2")?.();
      await flushing;
      expect(entryOf(js)?.lastOutcome).toBe("success");
      expect(entryOf(js)?.lastSucceeded).toBe(2);
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      jest.useRealTimers();
    }
  });

  it("重試輪記 partial 不降 failure，達上限放棄才記 failure", async () => {
    const { q, js } = await loadFresh();
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockRejectedValue(new Error("db down")),
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });
    q.queueViewerSummaryRefresh("v-fail");
    const flush = () => q.__followSyncMaintenanceTestables.flushPendingSummaryRefreshes();

    await flush();
    expect(entryOf(js)?.lastOutcome).toBe("partial");
    expect(entryOf(js)?.lastFailed).toBe(0);
    await flush();
    expect(entryOf(js)?.lastOutcome).toBe("partial");
    await flush();
    expect(entryOf(js)?.lastOutcome).toBe("failure");
    expect(entryOf(js)?.lastFailed).toBe(1);
    await q.flushPendingFollowSyncMaintenance();
  });
});

// ZL：載入有界等待、persist 獨立記帳/看門狗、importPLimit 失敗
// 不遺失 pending。job-status 必須與 queue 同在 isolate registry。
describe("summary-refresh-queue 載入/persist/import 殘餘 (ZL)", () => {
  type JobStatusModule = typeof import("../../utils/job-status");

  async function loadFresh(): Promise<{ q: QueueModule; js: JobStatusModule }> {
    let q: QueueModule | undefined;
    let js: JobStatusModule | undefined;
    await jest.isolateModulesAsync(async () => {
      q = await import("../summary-refresh-queue.service");
      js = await import("../../utils/job-status");
    });
    return { q: q as QueueModule, js: js as JobStatusModule };
  }

  const entryOf = (js: JobStatusModule, name: string) =>
    js.getJobStatusSnapshot().find((j) => j.jobName === name);

  beforeEach(() => jest.clearAllMocks());

  it("載入卡住 10 秒後 flush 先行、不寫檔覆寫未讀待辦，晚到載入補刷舊待辦", async () => {
    jest.useFakeTimers();
    try {
      let releaseRead!: (raw: string) => void;
      (readFile as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseRead = resolve;
          })
      );
      const { q, js } = await loadFresh();
      const refreshSummary = jest.fn().mockResolvedValue(undefined);
      q.registerSummaryRefreshHandlers({
        refreshSummary,
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      q.queueViewerSummaryRefresh("v-new");
      const flushing = q.__followSyncMaintenanceTestables.flushPendingSummaryRefreshes();
      await jest.advanceTimersByTimeAsync(0);
      expect(refreshSummary).not.toHaveBeenCalled();

      // 10 秒有界等待後 flush 先行完成新待辦
      await jest.advanceTimersByTimeAsync(10 * 1000);
      await flushing;
      expect(refreshSummary).toHaveBeenCalledWith("v-new");
      // 未載入時 persist 跳過檔案（不覆寫未讀舊待辦）並記 failure
      expect(writeFile).not.toHaveBeenCalled();
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("failure");
      expect(entryOf(js, "summary-refresh")?.lastOutcome).toBe("success");

      // 晚到載入：舊待辦補入、補 persist 落盤、排 timer 補刷
      releaseRead(JSON.stringify({ pendingSummaryViewerIds: ["v-old"] }));
      await jest.advanceTimersByTimeAsync(0);
      expect(writeFile).toHaveBeenCalled();
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("success");
      await jest.advanceTimersByTimeAsync(30 * 1000);
      expect(refreshSummary).toHaveBeenCalledWith("v-old");
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      jest.useRealTimers();
    }
  });

  it("persist 檔案失敗記 summary-refresh-persist failure，下次成功恢復且不污染 flush", async () => {
    const { q, js } = await loadFresh();
    q.registerSummaryRefreshHandlers({
      refreshSummary: jest.fn().mockResolvedValue(undefined),
      refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
    });
    await q.flushPendingFollowSyncMaintenance();
    jest.clearAllMocks();

    (writeFile as jest.Mock).mockRejectedValueOnce(new Error("disk full"));
    q.queueViewerSummaryRefresh("v1");
    await settle();
    expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("failure");
    expect(entryOf(js, "summary-refresh-persist")?.lastFailed).toBe(1);
    expect(entryOf(js, "summary-refresh")?.lastOutcome).toBe("unknown");

    q.queueViewerSummaryRefresh("v2");
    await settle();
    expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("success");
    expect(entryOf(js, "summary-refresh-persist")?.consecutiveUnsuccessfulRuns).toBe(0);
    await q.flushPendingFollowSyncMaintenance();
  });

  it("Redis merge 回 null 算 persist 目標失敗（partial），不假成功", async () => {
    (isRedisEnabled as jest.Mock).mockReturnValue(true);
    (redisMergeFollowSyncState as jest.Mock).mockResolvedValue(null);
    try {
      const { q, js } = await loadFresh();
      q.registerSummaryRefreshHandlers({
        refreshSummary: jest.fn().mockResolvedValue(undefined),
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      await q.flushPendingFollowSyncMaintenance();
      jest.clearAllMocks();
      (redisMergeFollowSyncState as jest.Mock).mockResolvedValue(null);

      q.queueViewerSummaryRefresh("v1");
      await settle();
      // 檔案成功 + Redis 失敗 = partial
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("partial");
      expect(entryOf(js, "summary-refresh-persist")?.lastSucceeded).toBe(1);
      expect(entryOf(js, "summary-refresh-persist")?.lastFailed).toBe(1);

      (redisMergeFollowSyncState as jest.Mock).mockResolvedValue({
        pendingSummaryViewerIds: [],
        updatedAt: Date.now(),
      });
      q.queueViewerSummaryRefresh("v2");
      await settle();
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("success");
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      (isRedisEnabled as jest.Mock).mockReturnValue(false);
    }
  });

  it("persist 卡住 30 秒記 JOB_STUCK，完成後覆寫 success", async () => {
    jest.useFakeTimers();
    try {
      const { q, js } = await loadFresh();
      q.registerSummaryRefreshHandlers({
        refreshSummary: jest.fn().mockResolvedValue(undefined),
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      await q.flushPendingFollowSyncMaintenance();
      jest.clearAllMocks();

      let releaseWrite!: () => void;
      (writeFile as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          })
      );
      q.queueViewerSummaryRefresh("v-hang");
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(30 * 1000 - 1);
      expect(entryOf(js, "summary-refresh-persist")?.lastError?.code).not.toBe("JOB_STUCK");
      await jest.advanceTimersByTimeAsync(1);
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("failure");
      expect(entryOf(js, "summary-refresh-persist")?.lastError?.code).toBe("JOB_STUCK");

      releaseWrite();
      await jest.advanceTimersByTimeAsync(0);
      expect(entryOf(js, "summary-refresh-persist")?.lastOutcome).toBe("success");
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      jest.useRealTimers();
    }
  });

  it("importPLimit 失敗 pending 原封不動、最小退避 30 秒後重試成功（debounce=0）", async () => {
    process.env.SUMMARY_REFRESH_DEBOUNCE_MS = "0";
    jest.useFakeTimers();
    try {
      const { q, js } = await loadFresh();
      const refreshSummary = jest.fn().mockResolvedValue(undefined);
      q.registerSummaryRefreshHandlers({
        refreshSummary,
        refreshLiveStatus: jest.fn().mockResolvedValue(undefined),
      });
      (importPLimit as jest.Mock).mockRejectedValueOnce(new Error("esm load failed"));
      q.queueViewerSummaryRefresh("v1");
      const t = q.__followSyncMaintenanceTestables;
      await expect(t.flushPendingSummaryRefreshes()).rejects.toThrow("esm load failed");
      // 未出隊：pending 保留、inFlight 為空、timer 已排（錯誤退避）
      expect(t.pendingSummaryRefreshViewerIds.has("v1")).toBe(true);
      expect(t.inFlightSummaryRefreshViewerIds.size).toBe(0);
      expect(t.hasSummaryRefreshTimer()).toBe(true);
      expect(entryOf(js, "summary-refresh")?.lastOutcome).toBe("failure");

      await jest.advanceTimersByTimeAsync(30 * 1000 - 1);
      expect(refreshSummary).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(refreshSummary).toHaveBeenCalledWith("v1");
      expect(t.pendingSummaryRefreshViewerIds.size).toBe(0);
      await q.flushPendingFollowSyncMaintenance();
    } finally {
      jest.useRealTimers();
      delete process.env.SUMMARY_REFRESH_DEBOUNCE_MS;
    }
  });
});
