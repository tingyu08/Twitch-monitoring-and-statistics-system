/* eslint-disable @typescript-eslint/no-require-imports -- resetModules 後同步重載模組需要 require */
/**
 * jobs/index 排程註冊測試（第 6 輪審查 VZ / rescore TEST-4）。
 *
 * 過去 startAllJobs 三階段註冊與 stopAllJobs 完全沒測試：漏註冊一個 job、
 * 階段延遲寫錯、關機停不掉都不會被發現。這支 mock 掉全部 job 模組與
 * node-cron，用 fake timers 逐階段斷言註冊時點，並用目錄比對鎖住
 * 「新增 *.job.ts 卻忘了在 index 註冊」——新檔案出現時目錄清單先紅，
 * 強迫同步更新本表與註冊。
 */

import { readdirSync } from "fs";
import { join } from "path";

// 每個 start 回傳不同的 task，stopAllJobs 才能逐一驗證停的是哪一個。
function mockMakeTask() {
  return { stop: jest.fn(), destroy: jest.fn() };
}

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => mockMakeTask()), validate: jest.fn(() => true) },
}));

jest.mock("../aggregate-daily-messages.job", () => ({
  startMessageAggregationJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../update-lifetime-stats.job", () => ({
  updateLifetimeStatsJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../data-retention.job", () => ({
  dataRetentionJob: { start: jest.fn(() => mockMakeTask()) },
}));
jest.mock("../stream-status.job", () => ({
  streamStatusJob: { start: jest.fn(() => mockMakeTask()) },
}));
jest.mock("../channel-stats-sync.job", () => ({
  channelStatsSyncJob: { start: jest.fn(() => mockMakeTask()) },
}));
jest.mock("../sync-user-follows.job", () => ({
  syncUserFollowsJob: { start: jest.fn(() => mockMakeTask()) },
}));
jest.mock("../../services/summary-refresh-queue.service", () => ({
  flushPendingFollowSyncMaintenance: jest.fn().mockResolvedValue(undefined),
  initializeFollowSyncMaintenance: jest.fn(),
}));
jest.mock("../validate-tokens.job", () => ({
  validateTokensJob: jest.fn(),
}));
jest.mock("../sync-videos.job", () => ({
  startSyncVideosJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../sync-subscriptions.job", () => ({
  startSyncSubscriptionsJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../update-live-status.job", () => ({
  startUpdateLiveStatusJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../cleanup-extension-heartbeat-dedup.job", () => ({
  startCleanupExtensionHeartbeatDedupJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../watch-time-reconciliation.job", () => ({
  startWatchTimeReconciliationJob: jest.fn(() => mockMakeTask()),
}));
jest.mock("../auto-join-live-channels.job", () => ({
  autoJoinLiveChannelsJob: { stop: jest.fn() },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// 閾值固定 100MB，memory guard 測試不受 env 影響
jest.mock("../../utils/memory-thresholds", () => ({
  MEMORY_THRESHOLDS: { CRITICAL_MB: 100 },
}));

type MockFn = jest.Mock;
type Task = { stop: MockFn; destroy: MockFn };

interface Loaded {
  startAllJobs: () => void;
  stopAllJobs: () => void;
  cronSchedule: MockFn;
  cronValidate: MockFn;
  logger: { info: MockFn; warn: MockFn; error: MockFn };
  // 階段 1
  streamStatusStart: MockFn;
  updateLiveStatusStart: MockFn;
  validateTokensJob: MockFn;
  // 階段 2
  messageAggregationStart: MockFn;
  lifetimeStatsStart: MockFn;
  channelStatsStart: MockFn;
  // 階段 3
  dataRetentionStart: MockFn;
  syncFollowsStart: MockFn;
  syncVideosStart: MockFn;
  syncSubscriptionsStart: MockFn;
  cleanupDedupStart: MockFn;
  reconciliationStart: MockFn;
  // 其他
  initializeFollowSyncMaintenance: MockFn;
  flushPendingFollowSyncMaintenance: MockFn;
  getFailedStartupComponents: () => string[];
  autoJoinStop: MockFn;
}

/** resetModules 後重新載入 index 與各 mock，registry 狀態每案乾淨。 */
function loadJobs(): Loaded {
  jest.resetModules();
  const index = require("../index");
  return {
    startAllJobs: index.startAllJobs,
    stopAllJobs: index.stopAllJobs,
    cronSchedule: require("node-cron").default.schedule,
    cronValidate: require("node-cron").default.validate,
    logger: require("../../utils/logger").logger,
    streamStatusStart: require("../stream-status.job").streamStatusJob.start,
    updateLiveStatusStart: require("../update-live-status.job").startUpdateLiveStatusJob,
    validateTokensJob: require("../validate-tokens.job").validateTokensJob,
    messageAggregationStart: require("../aggregate-daily-messages.job").startMessageAggregationJob,
    lifetimeStatsStart: require("../update-lifetime-stats.job").updateLifetimeStatsJob,
    channelStatsStart: require("../channel-stats-sync.job").channelStatsSyncJob.start,
    dataRetentionStart: require("../data-retention.job").dataRetentionJob.start,
    syncFollowsStart: require("../sync-user-follows.job").syncUserFollowsJob.start,
    syncVideosStart: require("../sync-videos.job").startSyncVideosJob,
    syncSubscriptionsStart: require("../sync-subscriptions.job").startSyncSubscriptionsJob,
    cleanupDedupStart: require("../cleanup-extension-heartbeat-dedup.job")
      .startCleanupExtensionHeartbeatDedupJob,
    reconciliationStart: require("../watch-time-reconciliation.job")
      .startWatchTimeReconciliationJob,
    initializeFollowSyncMaintenance: require("../../services/summary-refresh-queue.service")
      .initializeFollowSyncMaintenance,
    flushPendingFollowSyncMaintenance: require("../../services/summary-refresh-queue.service")
      .flushPendingFollowSyncMaintenance,
    autoJoinStop: require("../auto-join-live-channels.job").autoJoinLiveChannelsJob.stop,
    getFailedStartupComponents: require("../../utils/startup-state").getFailedStartupComponents,
  };
}

function stage2Starts(m: Loaded): MockFn[] {
  return [m.messageAggregationStart, m.lifetimeStatsStart, m.channelStatsStart];
}

function stage3Starts(m: Loaded): MockFn[] {
  return [
    m.dataRetentionStart,
    m.syncFollowsStart,
    m.syncVideosStart,
    m.syncSubscriptionsStart,
    m.cleanupDedupStart,
    m.reconciliationStart,
  ];
}

function allTasks(m: Loaded): Task[] {
  const starts = [
    m.streamStatusStart,
    m.updateLiveStatusStart,
    m.cronSchedule,
    ...stage2Starts(m),
    ...stage3Starts(m),
  ];
  return starts.map((fn) => {
    expect(fn).toHaveBeenCalledTimes(1);
    return fn.mock.results[0].value as Task;
  });
}

function setHeapMB(mb: number): void {
  jest.spyOn(process, "memoryUsage").mockReturnValue({
    rss: 0,
    heapTotal: 0,
    heapUsed: mb * 1024 * 1024,
    external: 0,
    arrayBuffers: 0,
  });
}

const MIN = 60 * 1000;

describe("jobs/index 排程註冊（VZ / TEST-4）", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.useFakeTimers();
    delete process.env.BACKEND_INSTANCE_COUNT;
    delete process.env.ENABLE_DISTRIBUTED_MODE;
    delete (global as { gc?: unknown }).gc;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
    delete (global as { gc?: unknown }).gc;
  });

  it("目錄裡每個 *.job.ts 都在註冊表內（新增 job 忘了註冊會先紅在這裡）", () => {
    const files = readdirSync(join(__dirname, ".."))
      .filter((name) => name.endsWith(".job.ts"))
      .sort();
    // auto-join-live-channels 由 unified-twitch.service 啟動（stopAllJobs 另外停）；
    // validate-tokens 由 index 直接 cron.schedule。其餘 11 個都必須經 index 註冊。
    expect(files).toEqual([
      "aggregate-daily-messages.job.ts",
      // AEX #63：setInterval 告警評估，由 index 在拒絕 cron 前啟動、stopAllJobs 停
      "alert-evaluation.job.ts",
      "auto-join-live-channels.job.ts",
      "channel-stats-sync.job.ts",
      "cleanup-extension-heartbeat-dedup.job.ts",
      "data-retention.job.ts",
      "stream-status.job.ts",
      "sync-subscriptions.job.ts",
      "sync-user-follows.job.ts",
      "sync-videos.job.ts",
      "update-lifetime-stats.job.ts",
      "update-live-status.job.ts",
      "validate-tokens.job.ts",
      "watch-time-reconciliation.job.ts",
    ]);
  });

  it("三階段註冊時點：階段1 立即、階段2 +5 分、階段3 +10 分，stopAllJobs 全停", () => {
    const m = loadJobs();
    m.startAllJobs();

    expect(m.initializeFollowSyncMaintenance).toHaveBeenCalledTimes(1);
    // 階段 1
    expect(m.streamStatusStart).toHaveBeenCalledTimes(1);
    expect(m.updateLiveStatusStart).toHaveBeenCalledTimes(1);
    expect(m.cronSchedule).toHaveBeenCalledTimes(1);
    expect(m.cronSchedule).toHaveBeenCalledWith("0 4 * * *", expect.any(Function), {
      timezone: "Asia/Taipei",
    });
    for (const fn of [...stage2Starts(m), ...stage3Starts(m)]) {
      expect(fn).not.toHaveBeenCalled();
    }

    jest.advanceTimersByTime(5 * MIN - 1);
    for (const fn of stage2Starts(m)) expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    for (const fn of stage2Starts(m)) expect(fn).toHaveBeenCalledTimes(1);
    for (const fn of stage3Starts(m)) expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(5 * MIN - 1);
    for (const fn of stage3Starts(m)) expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    const tasks = allTasks(m);
    expect(tasks).toHaveLength(12);
    expect(new Set(tasks).size).toBe(12);

    m.stopAllJobs();
    for (const task of tasks) {
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(task.destroy).toHaveBeenCalledTimes(1);
    }
    expect(m.autoJoinStop).toHaveBeenCalledTimes(1);
    expect(m.flushPendingFollowSyncMaintenance).toHaveBeenCalledTimes(1);

    // registry 已清空：再停一次不會重複 stop 同一個 task
    m.stopAllJobs();
    for (const task of tasks) expect(task.stop).toHaveBeenCalledTimes(1);
  });

  it("階段2 之前 stopAllJobs，後續階段永不啟動", () => {
    const m = loadJobs();
    m.startAllJobs();
    jest.advanceTimersByTime(1 * MIN);
    m.stopAllJobs();
    jest.advanceTimersByTime(60 * MIN);
    for (const fn of [...stage2Starts(m), ...stage3Starts(m)]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(m.streamStatusStart.mock.results[0].value.stop).toHaveBeenCalledTimes(1);
  });

  it("registerTask 去重：兩個 start 回傳同一 task 只停一次", () => {
    const m = loadJobs();
    const shared = mockMakeTask();
    m.streamStatusStart.mockReturnValue(shared);
    m.updateLiveStatusStart.mockReturnValue(shared);
    m.startAllJobs();
    m.stopAllJobs();
    expect(shared.stop).toHaveBeenCalledTimes(1);
    expect(shared.destroy).toHaveBeenCalledTimes(1);
  });

  it("token 驗證 cron callback：成功記 valid/total、失敗記 error 不拋出", async () => {
    const m = loadJobs();
    m.startAllJobs();
    const callback = m.cronSchedule.mock.calls[0][1] as () => Promise<void>;

    m.validateTokensJob.mockResolvedValue({ success: true, stats: { valid: 3, total: 5 } });
    await callback();
    expect(m.logger.info).toHaveBeenCalledWith("Jobs", expect.stringContaining("3/5"));

    // AAO：success=false（partial/failure）記 warn，不可記成完成
    m.validateTokensJob.mockResolvedValue({ success: false, stats: { valid: 0, total: 5 } });
    await callback();
    expect(m.logger.warn).toHaveBeenCalledWith("Jobs", expect.stringContaining("未完整完成"));

    const failure = new Error("twitch down");
    m.validateTokensJob.mockRejectedValue(failure);
    await expect(callback()).resolves.toBeUndefined();
    expect(m.logger.error).toHaveBeenCalledWith("Jobs", "Token 驗證失敗", failure);
  });

  it("channel stats memory guard：無 gc 時 heap 再高也立即啟動", () => {
    setHeapMB(9999);
    const m = loadJobs();
    m.startAllJobs();
    jest.advanceTimersByTime(5 * MIN);
    expect(m.channelStatsStart).toHaveBeenCalledTimes(1);
  });

  it("channel stats memory guard：heap 高延遲重試，降下來就啟動", () => {
    (global as { gc?: unknown }).gc = jest.fn();
    setHeapMB(200);
    const m = loadJobs();
    m.startAllJobs();

    jest.advanceTimersByTime(5 * MIN); // attempt 1：延遲
    expect(m.channelStatsStart).not.toHaveBeenCalled();
    expect(m.logger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("第 1/6 次延遲啟動")
    );

    jest.advanceTimersByTime(5 * MIN); // attempt 2：仍高
    expect(m.channelStatsStart).not.toHaveBeenCalled();

    setHeapMB(50);
    jest.advanceTimersByTime(5 * MIN); // attempt 3：heap 降下
    expect(m.channelStatsStart).toHaveBeenCalledTimes(1);
  });

  it("channel stats memory guard：第 6 次（T+30 分）強制啟動，之前不啟動", () => {
    (global as { gc?: unknown }).gc = jest.fn();
    setHeapMB(200);
    const m = loadJobs();
    m.startAllJobs();

    jest.advanceTimersByTime(30 * MIN - 1000);
    expect(m.channelStatsStart).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);
    expect(m.channelStatsStart).toHaveBeenCalledTimes(1);
    expect(m.logger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("已達延遲上限，強制啟動")
    );
  });

  it("channel stats guard 重試期間 stopAllJobs，不再啟動", () => {
    (global as { gc?: unknown }).gc = jest.fn();
    setHeapMB(200);
    const m = loadJobs();
    m.startAllJobs();
    jest.advanceTimersByTime(5 * MIN);
    expect(m.channelStatsStart).not.toHaveBeenCalled();
    m.stopAllJobs();
    jest.advanceTimersByTime(60 * MIN);
    expect(m.channelStatsStart).not.toHaveBeenCalled();
  });

  it("多實例宣告拒絕啟動 cron（AEP #54），分散式模式 warn，預設照常", () => {
    process.env.BACKEND_INSTANCE_COUNT = "3";
    process.env.ENABLE_DISTRIBUTED_MODE = "true";
    const m = loadJobs();
    expect(m.startAllJobs()).toBe(false);
    expect(m.logger.error).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("BACKEND_INSTANCE_COUNT=3")
    );
    expect(m.logger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("ENABLE_DISTRIBUTED_MODE=true")
    );
    // 推進假時鐘超過階段 3（10 分鐘）：延遲階段也不可啟動任何 job
    jest.advanceTimersByTime(11 * MIN);
    for (const fn of [
      m.streamStatusStart,
      m.updateLiveStatusStart,
      m.cronSchedule,
      ...stage2Starts(m),
      ...stage3Starts(m),
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
    // health 可見：cronJobs 記為 startup failure（degraded）
    expect(m.getFailedStartupComponents()).toEqual(["cronJobs"]);
    // follow-sync 維護初始化照常（登入仍會觸發該佇列）
    expect(m.initializeFollowSyncMaintenance).toHaveBeenCalledTimes(1);
    m.stopAllJobs();

    delete process.env.BACKEND_INSTANCE_COUNT;
    delete process.env.ENABLE_DISTRIBUTED_MODE;
    const m2 = loadJobs();
    expect(m2.startAllJobs()).toBe(true);
    expect(m2.logger.error).not.toHaveBeenCalled();
    expect(m2.getFailedStartupComponents()).toEqual([]);
    m2.stopAllJobs();
  });

  it("WM：非法 cron 表達式在 startAllJobs 開頭聚合 throw，不等階段 2/3", () => {
    process.env.CHANNEL_STATS_CRON = "not-a-cron";
    process.env.SYNC_SUBSCRIPTIONS_CRON = "also-bad";
    const m = loadJobs();
    m.cronValidate.mockReturnValue(false);
    expect(() => m.startAllJobs()).toThrow("CHANNEL_STATS_CRON");
    expect(() => m.startAllJobs()).toThrow("SYNC_SUBSCRIPTIONS_CRON");
    expect(m.streamStatusStart).not.toHaveBeenCalled();
    delete process.env.CHANNEL_STATS_CRON;
    delete process.env.SYNC_SUBSCRIPTIONS_CRON;
  });

  it("AER：純空白 cron 視同未設用預設，預檢不驗也不擋啟動（反轉 XX）", () => {
    process.env.CHANNEL_STATS_CRON = "  ";
    const m = loadJobs();
    // setupTests 設了 SYNC_SUBSCRIPTIONS_CRON，只讓空白值驗證失敗
    m.cronValidate.mockImplementation((value: string) => value.trim() !== "");
    expect(() => m.startAllJobs()).not.toThrow();
    expect(m.cronValidate).not.toHaveBeenCalledWith("  ");
    delete process.env.CHANNEL_STATS_CRON;
  });
});
