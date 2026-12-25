/**
 * Stream Status Job
 * 定時檢查實況主開播狀態並更新資料庫
 *
 * Story 3.3: 定時資料抓取與 EventSub 整合
 */

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { unifiedTwitchService } from "../services/unified-twitch.service";
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
import { memoryMonitor } from "../utils/memory-monitor";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { chatListenerManager } from "../services/chat-listener-manager";
import { endStreamSession, METRIC_SAMPLE_MINUTES } from "../services/stream-session.service";
import { getSessionWriteAuthority } from "../config/session-write-authority";
import { readEnv } from "../config/env-schema";
import { WriteGuardKeys } from "../constants";
import { cacheManager } from "../utils/cache-manager";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";

// 每 5 分鐘執行（第 0 秒觸發）
const STREAM_STATUS_CRON = process.env.STREAM_STATUS_CRON || "20 */5 * * * *";
const CRON_JITTER_MAX_MS = Number.parseInt(
  process.env.STREAM_STATUS_CRON_JITTER_MAX_MS || "5000",
  10
);
const JOB_CIRCUIT_BREAKER_NAME = "stream-status";

// Twitch API 單次查詢最大頻道數
const MAX_CHANNELS_PER_BATCH = 100;
const ACTIVE_SESSION_QUERY_CHUNK = 500;
// startedAt 差在此範圍內視為同一場直播（容忍各來源時間誤差）
const SAME_STREAM_STARTED_AT_TOLERANCE_MS = 60 * 1000;

// 超時時間（毫秒）- 優化：增加到 4 分鐘以處理大量頻道（286+）
const JOB_TIMEOUT_MS = 4 * 60 * 1000; // 4 分鐘

// 降低 stream_metrics 寫入頻率（預設每 10 分鐘採樣一次）；
// METRIC_SAMPLE_MINUTES 與結束場次上限門檻共用 stream-session.service 常數
const SESSION_WRITE_AUTHORITY = getSessionWriteAuthority();
const STREAM_STATUS_WRITES_SESSION = SESSION_WRITE_AUTHORITY !== "eventsub";
const STREAM_TRANSITION_GRACE_MS = readEnv("STREAM_TRANSITION_GRACE_MS"); // 同 update-live-status
const RECENT_CHANNEL_STATUS_MAX_AGE_MS = Number(
  process.env.STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS || 2 * 60 * 1000
);

// 避免循環依賴和類型錯誤，定義本地介面
interface MonitoredChannel {
  id: string;
  twitchChannelId: string;
  channelName: string;
  isLive: boolean;
  lastLiveCheckAt: Date | null;
  currentViewerCount: number | null;
  currentTitle: string | null;
  currentGameName: string | null;
  currentStreamStartedAt: Date | null;
}

interface ActiveStreamSession {
  id: string;
  channelId: string;
  /** 用於判斷是否為重開台（不同場直播） */
  twitchStreamId: string | null;
  startedAt: Date;
  avgViewers: number | null;
  peakViewers: number | null;
  title: string;
  category: string;
}

export interface StreamStatusResult {
  checked: number;
  online: number;
  offline: number;
  newSessions: number;
  endedSessions: number;
  /** 查詢失敗而跳過的頻道數（保持原狀態，不結束 session、不停監聽） */
  skipped: number;
  /** 本輪是否有任何批次查詢失敗（結果不完整） */
  degraded: boolean;
}

/** WV（ERR-2）：job-status 計數，不進 StreamStatusResult（回傳形狀不變）。 */
interface StreamStatusRunStats {
  channelFailures: number;
  timeoutSkipped: number;
  lastError: unknown;
}

interface LiveStreamInfo {
  id: string;
  userId: string;
  userName: string;
  title: string;
  gameName: string;
  viewerCount: number;
  startedAt: Date;
}

/** XC 拆分：逐頻道處理共用狀態，result/runStats 一律就地修改（並行計數）。 */
interface ChannelProcessContext {
  result: StreamStatusResult;
  runStats: StreamStatusRunStats;
  isTimedOut: () => boolean;
  sampleThisRun: boolean;
  liveStreamMap: Map<string, LiveStreamInfo>;
  activeSessionMap: Map<string, ActiveStreamSession>;
  failedChannelIdSet: Set<string>;
}

export class StreamStatusJob {
  private isRunning = false;
  private timeoutHandle: NodeJS.Timeout | null = null;

  /**
   * 啟動 Cron Job
   */
  private scheduledTask: ScheduledTask | null = null;

  /** 停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    stopCronTask(this.scheduledTask);
    this.scheduledTask = null;
  }

  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info("JOB", `開播狀態任務已排程：${STREAM_STATUS_CRON}`);

    this.scheduledTask = cron.schedule(STREAM_STATUS_CRON, async () => {
      if (CRON_JITTER_MAX_MS > 0) {
        const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
        if (jitterMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, jitterMs));
        }
      }
      await this.execute();
    });
    return this.scheduledTask;
  }

  /**
   * 執行開播狀態檢查（含超時機制）
   */
  async execute(): Promise<StreamStatusResult> {
    if (this.isRunning) {
      logger.debug("JOB", "開播狀態任務正在執行中，略過本次觸發");
      return {
        checked: 0,
        online: 0,
        offline: 0,
        newSessions: 0,
        endedSessions: 0,
        skipped: 0,
        degraded: false,
      };
    }

    // 記憶體檢查：如果記憶體不足，跳過此次執行
    if (memoryMonitor.isOverLimit()) {
      // 跳過本輪不可靜默回全 0 + degraded:false（看起來像「全部離線」），
      // 標記 degraded 並留 warn log。
      logger.warn("JOB", "記憶體超限，跳過本輪開播狀態檢查（degraded）");
      // WV（ERR-2）：整輪沒跑記 failure；記 partial 會蓋掉上一輪
      // failure 讓整體健康變回 healthy，不記則停在舊 success。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: 0,
        failed: 1,
        error: Object.assign(new Error("memory limit"), { code: "MEMORY_LIMIT" }),
      });
      return {
        checked: 0,
        online: 0,
        offline: 0,
        newSessions: 0,
        endedSessions: 0,
        skipped: 0,
        degraded: true,
      };
    }

    this.isRunning = true;
    const startTime = Date.now();
    logger.debug("JOB", "開始檢查開播狀態...");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("JOB", "開播狀態任務暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
      return {
        checked: 0,
        online: 0,
        offline: 0,
        newSessions: 0,
        endedSessions: 0,
        skipped: 0,
        degraded: false,
      };
    }

    const result: StreamStatusResult = {
      checked: 0,
      online: 0,
      offline: 0,
      newSessions: 0,
      endedSessions: 0,
      skipped: 0,
      degraded: false,
    };

    // 設定超時保護 - 使用 AbortController 模式
    let timeoutTriggered = false;
    this.timeoutHandle = setTimeout(() => {
      timeoutTriggered = true;
    }, JOB_TIMEOUT_MS);

    const runStats: StreamStatusRunStats = {
      channelFailures: 0,
      timeoutSkipped: 0,
      lastError: undefined,
    };
    try {
      await this.doExecute(result, () => timeoutTriggered, runStats);

      const duration = Date.now() - startTime;
      const skippedNote = result.skipped > 0 ? `、${result.skipped} 個跳過` : "";
      const degradedNote = result.degraded ? "（degraded：本輪查詢全部失敗）" : "";

      // 檢查是否因超時而提前結束
      if (timeoutTriggered) {
        logger.warn(
          "JOB",
          `開播狀態任務逾時（${duration}ms，已處理 ${result.checked} 個頻道），將在下次執行時繼續`
        );
      } else if (result.newSessions > 0 || result.endedSessions > 0) {
        // 只在有新場次或結束場次時輸出 info
        logger.info(
          "JOB",
          `開播狀態任務完成（${duration}ms）：${result.online} 個開播、${result.offline} 個離線、${result.newSessions} 個新場次、${result.endedSessions} 個結束場次${skippedNote}${degradedNote}`
        );
      } else {
        logger.debug(
          "JOB",
          `開播狀態任務完成（${duration}ms）：${result.online} 個開播、${result.offline} 個離線${skippedNote}${degradedNote}`
        );
      }

      // WV（ERR-2）：查詢失敗跳過的頻道算 failed（全部 stale 查詢
      // 失敗且無 fresh 成功時整輪 failure，不可假成功）；逐頻道
      // 處理 catch 另計；逾時未處理者 incomplete。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.online + result.offline,
        failed: result.skipped + runStats.channelFailures,
        incomplete: runStats.timeoutSkipped > 0,
        error: runStats.lastError,
      });
      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
      return result;
    } catch (error) {
      logger.error("JOB", "開播狀態任務執行失敗", error);
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.online + result.offline,
        failed: result.skipped + runStats.channelFailures + 1,
        incomplete: runStats.timeoutSkipped > 0,
        error,
      });
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
      throw error;
    } finally {
      if (this.timeoutHandle) {
        clearTimeout(this.timeoutHandle);
        this.timeoutHandle = null;
      }
      this.isRunning = false;
    }
  }

  /**
   * 實際執行邏輯（優化版：並行處理 + 減少 DB 查詢）
   * @param result 結果物件
   * @param isTimedOut 檢查是否已超時的函數
   */
  private async doExecute(
    result: StreamStatusResult,
    isTimedOut: () => boolean = () => false,
    runStats: StreamStatusRunStats = { channelFailures: 0, timeoutSkipped: 0, lastError: undefined }
  ): Promise<void> {
    // 不先做資料庫連線檢查：每個 Prisma 查詢都有自己的錯誤處理和重試，
    // DB 真的無法連線時後續查詢會失敗並被捕獲，先檢查只是多一次等待。

    // 採樣判斷以本輪觸發時間算一次，傳給每個頻道。原本在
    // updateStreamSession 內各自取分鐘數，頻道多時排後面的處理時已跨過
    // 採樣分鐘，永遠採不到 metric。
    const sampleThisRun =
      METRIC_SAMPLE_MINUTES <= 1 || new Date().getMinutes() % METRIC_SAMPLE_MINUTES === 0;

    // 2. 獲取所有需要監控的頻道
    const channels = await this.getActiveChannels();
    result.checked = channels.length;

    if (channels.length === 0) {
      logger.debug("JOB", "沒有需要監控的頻道");
      return;
    }

    // 3. 批次查詢開播狀態（skipped/degraded/lastError 在此就地寫入）
    const { liveStreamMap, failedChannelIdSet } = await this.collectLiveStreams(
      channels,
      result,
      runStats
    );

    // 4. 分批查詢所有 active sessions
    const channelIds = channels.map((c) => c.id);
    const activeSessions = await this.fetchActiveSessions(channelIds);
    const activeSessionMap = new Map(activeSessions.map((s) => [s.channelId, s]));

    // 5. 處理每個頻道的狀態變化（並行處理，限制並發數）
    // 優化：並發上限可調，預設提升以降低排程延遲
    const envLimit = Number(process.env.STREAM_STATUS_CONCURRENCY_LIMIT);
    const defaultLimit = process.env.NODE_ENV === "production" ? 2 : 4;
    const CONCURRENCY_LIMIT = Number.isFinite(envLimit) && envLimit > 0 ? envLimit : defaultLimit;

    const ctx: ChannelProcessContext = {
      result,
      runStats,
      isTimedOut,
      sampleThisRun,
      liveStreamMap,
      activeSessionMap,
      failedChannelIdSet,
    };
    const tasks = channels.map((channel) => () => this.processChannelStatus(channel, ctx));

    // 執行並發控制
    await this.runWithConcurrency(tasks, CONCURRENCY_LIMIT);

    // 6. 執行後觸發 GC（如果記憶體使用較高）
    if (memoryMonitor.isNearLimit() && global.gc) {
      global.gc();
    }
  }

  private async collectLiveStreams(
    channels: MonitoredChannel[],
    result: StreamStatusResult,
    runStats: StreamStatusRunStats
  ): Promise<{ liveStreamMap: Map<string, LiveStreamInfo>; failedChannelIdSet: Set<string> }> {
    const now = new Date();
    const staleTwitchChannelIds: string[] = [];
    const liveStreamMap = new Map<string, LiveStreamInfo>();

    for (const channel of channels) {
      if (this.hasFreshChannelStatus(channel, now)) {
        const freshStream = this.getFreshStreamFromChannel(channel);
        if (freshStream) {
          liveStreamMap.set(freshStream.userId, freshStream);
        }
        continue;
      }
      staleTwitchChannelIds.push(channel.twitchChannelId);
    }

    const {
      streams: liveStreams,
      failedChannelIds,
      lastError: fetchError,
    } = await this.fetchStreamStatuses(staleTwitchChannelIds);
    if (fetchError !== undefined) {
      runStats.lastError = fetchError;
    }
    for (const stream of liveStreams) {
      liveStreamMap.set(stream.userId, stream);
    }

    // 查詢失敗的頻道本輪完全跳過：不計 online/offline、不結束 session、
    // 不停聊天監聽。注意 endStreamSession 用 new Date 當
    // 結束時間，跳過只會讓直播時長晚一輪（約 5 分鐘）結算，遠好過誤判下播。
    const failedChannelIdSet = new Set(failedChannelIds);
    if (failedChannelIds.length > 0) {
      result.skipped = failedChannelIds.length;
      if (
        staleTwitchChannelIds.length > 0 &&
        failedChannelIds.length === staleTwitchChannelIds.length
      ) {
        result.degraded = true;
        logger.error(
          "JOB",
          "開播狀態查詢全部失敗，本輪結果不可靠（degraded），所有頻道狀態保持不變"
        );
      } else {
        logger.warn("JOB", `開播狀態查詢失敗，跳過 ${failedChannelIds.length} 個頻道`);
      }
    }

    logger.debug(
      "JOB",
      `正在監控 ${channels.length} 個頻道，使用 ${channels.length - staleTwitchChannelIds.length} 個近期快照，補抓 ${staleTwitchChannelIds.length} 個頻道，發現 ${liveStreamMap.size} 個直播中`
    );

    return { liveStreamMap, failedChannelIdSet };
  }

  private async processChannelStatus(
    channel: MonitoredChannel,
    ctx: ChannelProcessContext
  ): Promise<void> {
    const { result, runStats } = ctx;
    // 查詢失敗的頻道：跳過整個 task（連 stopListening 也不能跑），保持原狀態
    if (ctx.failedChannelIdSet.has(channel.twitchChannelId)) {
      return;
    }

    // 檢查是否已超時（failed 檢查在前，否則 timeoutSkipped 多算）
    if (ctx.isTimedOut()) {
      runStats.timeoutSkipped++;
      return;
    }

    const stream = ctx.liveStreamMap.get(channel.twitchChannelId);
    const activeSession = ctx.activeSessionMap.get(channel.id);

    try {
      if (await this.handlePendingTransition(channel, stream, activeSession, result)) {
        return;
      }
      if (stream) {
        await this.handleLiveChannel(channel, stream, activeSession, ctx);
      } else if (activeSession) {
        await this.handleOfflineSession(channel, activeSession, result);
      } else {
        // 未開播且無進行中 session
        result.offline++;
      }
    } catch (err) {
      runStats.channelFailures++;
      runStats.lastError = err;
      logger.error("JOB", `處理頻道狀態失敗：${channel.channelName}`, err);
    }
  }

  /** 寬限期內的待確認開播；回 true 表示本頻道已處理完。 */
  private async handlePendingTransition(
    channel: MonitoredChannel,
    stream: LiveStreamInfo | undefined,
    activeSession: ActiveStreamSession | undefined,
    result: StreamStatusResult
  ): Promise<boolean> {
    // viewerCount=null 時 會改查 Helix；Helix 未收錄新場時 DB 仍 isLive
    // 且 startedAt 在寬限內，不可誤判下播/stopListening。舊場以新 startedAt 結束。
    const pendingStartedAt = channel.currentStreamStartedAt;
    if (
      stream ||
      !channel.isLive ||
      !pendingStartedAt ||
      Date.now() - pendingStartedAt.getTime() < 0 ||
      Date.now() - pendingStartedAt.getTime() >= STREAM_TRANSITION_GRACE_MS
    ) {
      return false;
    }
    if (
      activeSession &&
      STREAM_STATUS_WRITES_SESSION &&
      this.isDifferentStream(activeSession, {
        id: `channel:${channel.id}:${pendingStartedAt.toISOString()}`,
        startedAt: pendingStartedAt,
      })
    ) {
      await this.endStreamSession(activeSession, pendingStartedAt, channel);
      result.endedSessions++;
    }
    result.online++;
    return true;
  }

  private async handleLiveChannel(
    channel: MonitoredChannel,
    stream: LiveStreamInfo,
    activeSession: ActiveStreamSession | undefined,
    ctx: ChannelProcessContext
  ): Promise<void> {
    const { result } = ctx;
    if (!activeSession) {
      // 新開播：建立 session
      if (STREAM_STATUS_WRITES_SESSION) {
        await this.createStreamSession(channel, stream);
        result.newSessions++;
      }
      result.online++;
    } else if (STREAM_STATUS_WRITES_SESSION && this.isDifferentStream(activeSession, stream)) {
      // 兩次輪詢間下播又重開台時，不得把新場次併入舊 session。
      // 舊 session 以新場次的 startedAt 結束（真實下播時間必早於此），再建新 session。
      // authority 非 job（eventsub）時不寫 session，落到下方既有分支。
      await this.endStreamSession(activeSession, stream.startedAt, channel);
      result.endedSessions++;
      await this.createStreamSession(channel, stream);
      result.newSessions++;
      result.online++;
    } else {
      // 持續開播：更新 session 資訊 (直接使用 activeSession 物件，不需再查詢)
      await this.updateStreamSession(activeSession, stream, ctx.sampleThisRun);
      result.online++;
    }
  }

  private hasRestartedSinceSnapshot(
    channel: MonitoredChannel,
    current: { isLive: boolean; currentStreamStartedAt: Date | null } | null
  ): boolean {
    const restartedAt = current?.currentStreamStartedAt ?? null;
    return (
      !!current?.isLive &&
      (!channel.isLive ||
        (restartedAt?.getTime() ?? null) !== (channel.currentStreamStartedAt?.getTime() ?? null))
    );
  }

  private async handleOfflineSession(
    channel: MonitoredChannel,
    activeSession: ActiveStreamSession,
    result: StreamStatusResult
  ): Promise<void> {
    // 快照可能已過期（寫入佇列等待期間頻道重開台，EventSub /
    // update-live-status 已把 DB 改成直播中）。動作前重查，與快照
    // 不同才算重開台；未變（仍是舊場 isLive）照常結束，避免永遠關不掉。
    const current = await prisma.channel.findUnique({
      where: { id: channel.id },
      select: { isLive: true, currentStreamStartedAt: true },
    });
    if (this.hasRestartedSinceSnapshot(channel, current)) {
      const restartedAt = current?.currentStreamStartedAt ?? null;
      if (
        restartedAt &&
        STREAM_STATUS_WRITES_SESSION &&
        this.isDifferentStream(activeSession, {
          id: `channel:${channel.id}:${restartedAt.toISOString()}`,
          startedAt: restartedAt,
        })
      ) {
        await this.endStreamSession(activeSession, restartedAt, channel);
        result.endedSessions++;
      }
      result.online++;
      return;
    }
    // 已下播：結束 session (直接使用 activeSession 物件)
    if (STREAM_STATUS_WRITES_SESSION) {
      await this.endStreamSession(activeSession, undefined, channel);
    }
    // 釋放 listener slot
    await chatListenerManager.stopListening(channel.channelName);
    if (STREAM_STATUS_WRITES_SESSION) {
      result.endedSessions++;
    }
    result.offline++;
  }

  /**
   * 簡單的並發控制器
   */
  private async runWithConcurrency(
    tasks: Array<() => Promise<void>>,
    limit: number
  ): Promise<void> {
    if (tasks.length === 0) {
      return;
    }

    const workerCount = Math.max(1, Math.min(limit, tasks.length));
    let nextIndex = 0;

    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const taskIndex = nextIndex;
        nextIndex += 1;

        if (taskIndex >= tasks.length) {
          return;
        }

        await tasks[taskIndex]();
      }
    });

    await Promise.all(workers);
  }

  /**
   * 獲取所有需要監控的頻道
   */
  private async getActiveChannels(): Promise<MonitoredChannel[]> {
    const channels = (await prisma.channel.findMany({
      where: { isMonitored: true },
      select: {
        id: true,
        streamerId: true,
        twitchChannelId: true,
        channelName: true,
        isLive: true,
        lastLiveCheckAt: true,
        currentViewerCount: true,
        currentTitle: true,
        currentGameName: true,
        currentStreamStartedAt: true,
      },
    })) as MonitoredChannel[];

    if (process.env.NODE_ENV !== "production") {
      logger.debug("JOB", `頻道統計：目前監控中 ${channels.length} 個頻道`);
    }

    return channels;
  }

  /**
   * 批次查詢開播狀態
   *
   * 失敗的批次會原地重試一次（間隔約 1 秒，補網路錯誤與 5xx；Twurple 內部
   * 會處理 429 排隊）；重試仍失敗時，該批頻道會列入 failedChannelIds，
   * 由呼叫端跳過（保持原狀態），絕對不能當成離線處理。
   */
  private async fetchStreamStatuses(twitchChannelIds: string[]): Promise<{
    streams: Array<{
      id: string;
      userId: string;
      userName: string;
      title: string;
      gameName: string;
      viewerCount: number;
      startedAt: Date;
    }>;
    failedChannelIds: string[];
    lastError: unknown;
  }> {
    if (twitchChannelIds.length === 0) {
      return { streams: [], failedChannelIds: [], lastError: undefined };
    }

    const allStreams: Array<{
      id: string;
      userId: string;
      userName: string;
      title: string;
      gameName: string;
      viewerCount: number;
      startedAt: Date;
    }> = [];
    const failedChannelIds: string[] = [];
    let lastError: unknown;

    // 分批查詢 (每批最多 100 個)
    for (let i = 0; i < twitchChannelIds.length; i += MAX_CHANNELS_PER_BATCH) {
      const batch = twitchChannelIds.slice(i, i + MAX_CHANNELS_PER_BATCH);

      try {
        const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
        allStreams.push(...streams);
      } catch (error) {
        logger.warn("JOB", `批次查詢失敗（${i}-${i + batch.length}），1 秒後重試一次`, error);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
          allStreams.push(...streams);
        } catch (retryError) {
          lastError = retryError;
          logger.error("JOB", `批次查詢重試失敗，跳過 ${batch.length} 個頻道`, retryError);
          failedChannelIds.push(...batch);
        }
      }

      // 記憶體/CPU 優化：僅在記憶體壓力高時短暫休息
      if (i + MAX_CHANNELS_PER_BATCH < twitchChannelIds.length && memoryMonitor.isNearLimit()) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    return { streams: allStreams, failedChannelIds, lastError };
  }

  private hasFreshChannelStatus(channel: MonitoredChannel, now: Date): boolean {
    if (!channel.lastLiveCheckAt) {
      return false;
    }

    const ageMs = now.getTime() - channel.lastLiveCheckAt.getTime();
    if (ageMs < 0 || ageMs > RECENT_CHANNEL_STATUS_MAX_AGE_MS) {
      return false;
    }

    if (!channel.isLive) {
      return true;
    }

    // EventSub 開台先清 viewerCount/title/game 為 null，取得 Helix 真實快照前不算新鮮，避免假 0 樣本
    return Boolean(channel.currentStreamStartedAt) && channel.currentViewerCount !== null;
  }

  private getFreshStreamFromChannel(channel: MonitoredChannel): {
    id: string;
    userId: string;
    userName: string;
    title: string;
    gameName: string;
    viewerCount: number;
    startedAt: Date;
  } | null {
    if (!channel.isLive || !channel.currentStreamStartedAt) {
      return null;
    }

    return {
      id: `channel:${channel.id}:${channel.currentStreamStartedAt.toISOString()}`,
      userId: channel.twitchChannelId,
      userName: channel.channelName,
      title: channel.currentTitle || channel.channelName,
      // 沒設分類時 Helix 回空字串，如實保留；不可冒充 Just Chatting 寫入場次
      gameName: channel.currentGameName ?? "",
      viewerCount: channel.currentViewerCount ?? 0,
      startedAt: channel.currentStreamStartedAt,
    };
  }

  /**
   * 判斷目前直播是否與進行中 session 為不同場次。
   * - startedAt 相差超過 60 秒 → 不同場
   * - 兩邊皆為 Helix 真實 id 且不同 → 不同場
   * - 任一邊為合成 id（channel:<id>:<startedAt> 或 eventsub_<id>_<ms>）
   * 只比 startedAt，避免合成 id 升級為真實 id 時誤切。
   */
  private isDifferentStream(
    activeSession: { twitchStreamId: string | null; startedAt: Date },
    stream: { id: string; startedAt: Date }
  ): boolean {
    const startedAtDiffMs = Math.abs(
      stream.startedAt.getTime() - activeSession.startedAt.getTime()
    );
    if (startedAtDiffMs > SAME_STREAM_STARTED_AT_TOLERANCE_MS) {
      return true;
    }

    const sessionId = activeSession.twitchStreamId;
    // Helix 真實 stream id 是純數字；channel:/eventsub_
    // 都是合成 id。只認 channel: 會把 eventsub_ 誤判真實 id 而切場。
    const bothReal = !!sessionId && /^\d+$/.test(sessionId) && /^\d+$/.test(stream.id);
    return bothReal && sessionId !== stream.id;
  }

  /**
   * 分批查詢 active sessions（降低 DB 壓力）
   */
  private async fetchActiveSessions(channelIds: string[]): Promise<ActiveStreamSession[]> {
    if (channelIds.length === 0) {
      return [];
    }

    const sessions: ActiveStreamSession[] = [];
    for (let i = 0; i < channelIds.length; i += ACTIVE_SESSION_QUERY_CHUNK) {
      const chunk = channelIds.slice(i, i + ACTIVE_SESSION_QUERY_CHUNK);
      const activeSessions = (await prisma.streamSession.findMany({
        where: {
          endedAt: null,
          channelId: { in: chunk },
        },
        select: {
          id: true,
          channelId: true,
          twitchStreamId: true,
          startedAt: true,
          avgViewers: true,
          peakViewers: true,
          title: true,
          category: true,
        },
      })) as ActiveStreamSession[];
      sessions.push(...activeSessions);
    }

    return sessions;
  }

  /**
   * 建立新的 StreamSession（優化版：減少 DB 查詢）
   */
  private async createStreamSession(
    channel: { id: string; channelName: string; streamerId?: string | null },
    stream: {
      id: string;
      title: string;
      gameName: string;
      viewerCount: number;
      startedAt: Date;
    }
  ): Promise<void> {
    let isGenuinelyNew = false;
    let abortedUnmonitored = false;
    await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_CREATE, async () => {
      // 建立/重開 session 前先在交易內條件寫入 channel 列
      // （isMonitored=true 才通過），擋住「讀取後被 cleanup 停用」的競態，
      // 否則會在停用頻道上留下永遠關不掉的 open session。順序比照
      // EventSub online：先寫 channel 列拿列鎖，再動 session。
      await prisma.$transaction(async (tx) => {
        const locked = await tx.channel.updateMany({
          where: { id: channel.id, isMonitored: true },
          data: { updatedAt: new Date() },
        });
        if (locked.count === 0) {
          abortedUnmonitored = true;
          return;
        }

        // twitchStreamId 有兩種來源——Helix 真實 id 與
        // 快照合成 id（channel:<id>:<startedAt>）。只用 twitchStreamId
        // 去重時，同一場直播換路徑回來會新建重疊 session 重複計算時數；
        // 改以 (channelId, startedAt) 為路徑無關的同一場直播鍵。
        const existing = await tx.streamSession.findFirst({
          where: {
            OR: [
              { twitchStreamId: stream.id },
              { channelId: channel.id, startedAt: stream.startedAt },
            ],
          },
          orderBy: { createdAt: "asc" },
          select: { id: true, twitchStreamId: true, peakViewers: true },
        });
        // 以 startedAt 找到的既有 session 若兩邊都是真實 id
        // 且不同，是不同場直播（重開台切分後 startedAt 恰相同），不得重開舊的。
        const existingId = existing?.twitchStreamId;
        const incompatibleExisting =
          !!existingId &&
          /^\d+$/.test(existingId) &&
          /^\d+$/.test(stream.id) &&
          existingId !== stream.id;
        const reusableExisting = incompatibleExisting ? null : existing;
        isGenuinelyNew = !reusableExisting;

        const isSyntheticId = !/^\d+$/.test(stream.id); // channel:/eventsub_ 合成 id 不覆寫真實 id
        const session = reusableExisting
          ? await tx.streamSession.update({
              where: { id: reusableExisting.id },
              data: {
                // 合成 id 建立的 session 後來拿到真實 id 時升級；反之保留真實 id。
                ...(isSyntheticId ? {} : { twitchStreamId: stream.id }),
                title: stream.title,
                category: stream.gameName,
                // 重開不得把歷史峰值覆寫成當下觀眾數（計數倒退）。
                peakViewers: Math.max(reusableExisting.peakViewers ?? 0, stream.viewerCount),
                endedAt: null,
                durationSeconds: null,
              },
            })
          : await tx.streamSession.create({
              data: {
                channelId: channel.id,
                twitchStreamId: stream.id,
                startedAt: stream.startedAt,
                title: stream.title,
                category: stream.gameName,
                avgViewers: stream.viewerCount,
                peakViewers: stream.viewerCount,
              },
            });

        await tx.streamMetric.create({
          data: {
            streamSessionId: session.id,
            viewerCount: stream.viewerCount,
            timestamp: new Date(),
          },
        });
      });
    });

    if (abortedUnmonitored) {
      logger.debug("JOB", `頻道已停用，略過 session 建立：${channel.channelName}`);
    } else {
      await this.invalidateSessionCaches(channel.id, channel.streamerId);
      if (isGenuinelyNew) {
        logger.info("JOB", `新開播：${channel.channelName} - ${stream.title}`);
      } else {
        logger.info(
          "JOB",
          `恢復開播（session 重新開啟）：${channel.channelName} - ${stream.title}`
        );
      }
    }
  }

  /**
   * 更新進行中的 StreamSession（優化版：使用已有的 session 物件）
   */
  private async updateStreamSession(
    activeSession: {
      id: string;
      peakViewers: number | null;
      avgViewers: number | null;
      title: string;
      category: string;
    },
    stream: {
      title: string;
      gameName: string;
      viewerCount: number;
    },
    shouldSampleMetric: boolean
  ): Promise<void> {
    // 計算數值（避免每次都 count stream_metrics）
    const newPeak = Math.max(activeSession.peakViewers || 0, stream.viewerCount);
    const now = new Date();
    // shouldSampleMetric 由 doExecute 依本輪觸發時間統一決定

    // 以 EMA 近似更新平均值，避免高成本 count 查詢
    const currentAvg = activeSession.avgViewers;
    const newAvg =
      currentAvg === null
        ? stream.viewerCount
        : Math.round(currentAvg * 0.8 + stream.viewerCount * 0.2);

    const hasBaseChanges =
      activeSession.title !== stream.title ||
      activeSession.category !== stream.gameName ||
      (activeSession.peakViewers || 0) !== newPeak;
    const shouldUpdateAvg = shouldSampleMetric || currentAvg === null;

    if (!hasBaseChanges && !shouldUpdateAvg && !shouldSampleMetric) {
      return;
    }

    await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_UPDATE, async () => {
      // 直接更新
      const updated = await prisma.streamSession.updateMany({
        where: { id: activeSession.id, endedAt: null }, // 已結束不覆寫真平均
        data: {
          title: stream.title,
          category: stream.gameName,
          ...(shouldSampleMetric || currentAvg === null ? { avgViewers: newAvg } : {}),
          peakViewers: newPeak,
        },
      });

      if (shouldSampleMetric && updated.count > 0) {
        await prisma.streamMetric.create({
          data: {
            streamSessionId: activeSession.id,
            viewerCount: stream.viewerCount,
            timestamp: now,
          },
        });
      }
    });
  }

  /**
   * 結束 StreamSession（優化版：直接更新）
   */
  /** session 建立/結束後清 channel/streamer 快取 */
  private async invalidateSessionCaches(
    channelId: string,
    streamerId?: string | null
  ): Promise<void> {
    try {
      await cacheManager.invalidateTag(`channel:${channelId}`);
      if (streamerId) {
        await cacheManager.invalidateTag(`streamer:${streamerId}`);
      }
    } catch (error) {
      logger.warn("JOB", "失效 session 相關快取失敗", error);
    }
  }

  private async endStreamSession(
    activeSession: { id: string; startedAt: Date },
    endedAtOverride?: Date,
    channel?: { id: string; streamerId?: string | null }
  ): Promise<void> {
    // 結束語意（上限/真平均/條件寫入）集中 stream-session.service（WL）；
    // 重開台切分以新場次 startedAt 結束舊 session 由 endedAtOverride 傳入。
    // 閘門不可重入，由呼叫端（此處）持有。
    const result = await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, () =>
      endStreamSession({ session: activeSession, endedAtOverride })
    );

    if (result.ended) {
      logger.info(
        "JOB",
        `下播: Session ${activeSession.id} (${Math.floor(result.durationSeconds / 60)} 分鐘)`
      );
    }
    if (channel) {
      await this.invalidateSessionCaches(channel.id, channel.streamerId);
    }
  }
}

// 匯出單例
export const streamStatusJob = new StreamStatusJob();
