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
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";

// 每 5 分鐘執行（第 0 秒觸發）
const STREAM_STATUS_CRON = process.env.STREAM_STATUS_CRON || "20 */5 * * * *";
const CRON_JITTER_MAX_MS = readEnv("STREAM_STATUS_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "stream-status";

// Twitch API 單次查詢最大頻道數
const MAX_CHANNELS_PER_BATCH = 100;
const ACTIVE_SESSION_QUERY_CHUNK = 500;
// startedAt 差在此範圍內視為同一場直播（容忍各來源時間誤差）
const SAME_STREAM_STARTED_AT_TOLERANCE_MS = 60 * 1000;

// 超時時間（毫秒）- 優化：增加到 4 分鐘以處理大量頻道（286+）
const JOB_TIMEOUT_MS = 4 * 60 * 1000; // 4 分鐘
// YL：任一 await 永不返回時 isRunning 永久卡住、後續 cron 靜默回
// 全 0。唯讀查詢另加 withTimeout 讓該輪自己結束；寫入不可 race
// （guard 內提早釋放或 guard 外舊資料後執行），卡住時由看門狗在
// 逾時後 30 秒記 failure 讓 health 看得見，但不強制釋放
// isRunning——write guard 串行下新輪第一次寫入照樣卡，且舊輪復活
// 可能結束新輪場次/stopListening/覆寫 job-status。
// YZ（YU 後）：等鎖寫入不再永久卡——lock_timeout 預設 20 秒
// （DB_LOCK_TIMEOUT_MS）讓 DB 以 55P03 回錯、guard 釋放，本 job
// 寫入無重試，單次取鎖約 20 秒（lock_timeout 每次取鎖分開計時，
// 多列語句逐列等鎖可累加；同輪 worker 共用 stream-session guard
// 串行、shared/eventsub 模式 EventSub 持同 guard 跑重試、
// JOB_WRITE_GUARD_MODE=global 等其他 job，等 guard 的時間另計，
// 可超過看門狗 30 秒餘裕）。需人工處理的範圍縮小為：語句執行中
// 卡死（刻意未設 statement_timeout，見 pool-config）、非 DB
// await 永不返回、lock_timeout 未生效（env 設 0 且 role 無預設，
// 或 PgBouncer 忽略 startup 參數）。
// YR：逾時旗標另在 fetchStreamStatuses 批次間與重試前檢查，補抓
// 截斷時整輪直接結算（見 doExecute），不再逐頻道空轉。
const JOB_STUCK_MS = JOB_TIMEOUT_MS + 30 * 1000;

// 降低 stream_metrics 寫入頻率（預設每 10 分鐘採樣一次）；
// METRIC_SAMPLE_MINUTES 與結束場次上限門檻共用 stream-session.service 常數
const SESSION_WRITE_AUTHORITY = getSessionWriteAuthority();
const STREAM_STATUS_WRITES_SESSION = SESSION_WRITE_AUTHORITY !== "eventsub";
const STREAM_TRANSITION_GRACE_MS = readEnv("STREAM_TRANSITION_GRACE_MS"); // 同 update-live-status
const RECENT_CHANNEL_STATUS_MAX_AGE_MS = readEnv("STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS");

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
  /** 只計真正新建的 session；重開舊場計 reopenedSessions（YL） */
  newSessions: number;
  /** 重開已結束的舊 session（endedAt 有值）數；沿用仍開著的不計 */
  reopenedSessions: number;
  endedSessions: number;
  /** 查詢失敗而跳過的頻道數（保持原狀態，不結束 session、不停監聽） */
  skipped: number;
  /**
   * 本輪結果整體不可靠：需補抓的頻道查詢全部失敗，或記憶體超限
   * 整輪未跑。部分批次失敗看 skipped（YL：原註解「任何批次失敗」
   * 與實作矛盾，部分失敗已由 skipped + recordJobRun failed 表達）。
   */
  degraded: boolean;
}

/** WV（ERR-2）：job-status 計數，不進 StreamStatusResult（回傳形狀不變）。 */
interface StreamStatusRunStats {
  channelFailures: number;
  timeoutSkipped: number;
  /** 處理途中頻道被停用、中止建 session 數；進 recordJobRun notFound
   * （不算成功不算失敗，停用是正常競態，不降級 outcome） */
  abortedUnmonitored: number;
  /** 看門狗 log 用的目前階段 */
  stage: string;
  lastError: unknown;
}

function emptyStreamStatusResult(degraded = false): StreamStatusResult {
  return {
    checked: 0,
    online: 0,
    offline: 0,
    newSessions: 0,
    reopenedSessions: 0,
    endedSessions: 0,
    skipped: 0,
    degraded,
  };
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

/** YL：createStreamSession 結果，呼叫端據此計數（見 handleLiveChannel）。 */
type CreateSessionOutcome = "created" | "reopened" | "alreadyOpen" | "aborted";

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
  private stuckHandle: NodeJS.Timeout | null = null;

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
      return emptyStreamStatusResult();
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
      return emptyStreamStatusResult(true);
    }

    this.isRunning = true;
    const startTime = Date.now();
    logger.debug("JOB", "開始檢查開播狀態...");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("JOB", "開播狀態任務暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
      return emptyStreamStatusResult();
    }

    const result = emptyStreamStatusResult();
    const runStats: StreamStatusRunStats = {
      channelFailures: 0,
      timeoutSkipped: 0,
      abortedUnmonitored: 0,
      stage: "初始化",
      lastError: undefined,
    };

    // 設定超時保護 - 使用 AbortController 模式
    let timeoutTriggered = false;
    this.timeoutHandle = setTimeout(() => {
      timeoutTriggered = true;
    }, JOB_TIMEOUT_MS);
    // YL 看門狗：只記 failure 讓卡住看得見，不釋放 isRunning（理由見
    // JOB_STUCK_MS 註解）；只是慢時本輪結束的 recordJobRun 會覆寫。
    // YR：succeeded 固定 0——recordJobRun 只有 failed>0 且
    // succeeded=0 才判 failure，health 也只有 failure 才降整體狀態；
    // 帶已處理數會變 partial，卡住反而看不見。實際進度寫進 log。
    this.stuckHandle = setTimeout(() => {
      logger.error(
        "JOB",
        `開播狀態任務疑似卡住（已執行 ${JOB_STUCK_MS}ms，階段：${runStats.stage}，` +
          `已處理 ${result.online + result.offline}/${result.checked} 個頻道），` +
          "不強制釋放以免與舊輪並行寫入；先查 pg_stat_activity／pg_blocking_pids " +
          "是否等鎖（等鎖者 lock_timeout 會自行回錯），處理後仍不結束再重啟後端"
      );
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: 0,
        failed: result.skipped + runStats.channelFailures + 1,
        incomplete: true,
        notFound: runStats.abortedUnmonitored,
        error: Object.assign(new Error("stream-status job stuck"), { code: "JOB_STUCK" }),
      });
    }, JOB_STUCK_MS);
    try {
      await this.doExecute(result, () => timeoutTriggered, runStats);

      const duration = Date.now() - startTime;
      const skippedNote = result.skipped > 0 ? `、${result.skipped} 個跳過` : "";
      const reopenedNote =
        result.reopenedSessions > 0 ? `、${result.reopenedSessions} 個重開場次` : "";
      const degradedNote = result.degraded ? "（degraded：需補抓的頻道查詢全部失敗）" : "";
      const summary =
        `${result.online} 個開播、${result.offline} 個離線、` +
        `${result.newSessions} 個新場次${reopenedNote}、${result.endedSessions} 個結束場次` +
        `${skippedNote}${degradedNote}`;

      if (timeoutTriggered && runStats.timeoutSkipped > 0) {
        // YL：checked 是頻道總數不是已處理數；每頻道恰走查詢失敗/
        // 逾時跳過/進入處理三出口之一，已處理可精確推算。下一輪
        // 從頭重跑、沒有續跑，不可寫「繼續」。
        const processed = result.checked - result.skipped - runStats.timeoutSkipped;
        logger.warn(
          "JOB",
          `開播狀態任務逾時（${duration}ms，已處理 ${processed}/${result.checked} 個頻道、` +
            `逾時跳過 ${runStats.timeoutSkipped} 個，下一輪重新檢查）：${summary}`
        );
      } else if (
        result.newSessions > 0 ||
        result.reopenedSessions > 0 ||
        result.endedSessions > 0
      ) {
        // 只在有場次變化時輸出 info；逾時但全部處理完不算跳過
        const timeoutNote = timeoutTriggered ? "（處理中逾時但全部完成）" : "";
        logger.info("JOB", `開播狀態任務完成（${duration}ms）：${summary}${timeoutNote}`);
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
        notFound: runStats.abortedUnmonitored,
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
        notFound: runStats.abortedUnmonitored,
        error,
      });
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
      throw error;
    } finally {
      if (this.timeoutHandle) {
        clearTimeout(this.timeoutHandle);
        this.timeoutHandle = null;
      }
      if (this.stuckHandle) {
        clearTimeout(this.stuckHandle);
        this.stuckHandle = null;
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
    runStats: StreamStatusRunStats = {
      channelFailures: 0,
      timeoutSkipped: 0,
      abortedUnmonitored: 0,
      stage: "初始化",
      lastError: undefined,
    }
  ): Promise<void> {
    // 不先做資料庫連線檢查：每個 Prisma 查詢都有自己的錯誤處理和重試，
    // DB 真的無法連線時後續查詢會失敗並被捕獲，先檢查只是多一次等待。

    // 採樣判斷以本輪觸發時間算一次，傳給每個頻道。原本在
    // updateStreamSession 內各自取分鐘數，頻道多時排後面的處理時已跨過
    // 採樣分鐘，永遠採不到 metric。
    const sampleThisRun =
      METRIC_SAMPLE_MINUTES <= 1 || new Date().getMinutes() % METRIC_SAMPLE_MINUTES === 0;

    // 2. 獲取所有需要監控的頻道
    runStats.stage = "讀取監控頻道";
    const channels = await this.getActiveChannels();
    result.checked = channels.length;

    if (channels.length === 0) {
      logger.debug("JOB", "沒有需要監控的頻道");
      return;
    }

    // 3. 批次查詢開播狀態（skipped/degraded/lastError 在此就地寫入）
    runStats.stage = "查詢開播狀態";
    const { liveStreamMap, failedChannelIdSet, truncated } = await this.collectLiveStreams(
      channels,
      result,
      runStats,
      isTimedOut
    );

    if (truncated) {
      // YR：補抓中途逾時，未抓到的頻道不可進入離線判斷，已抓到的
      // 也不再處理（YL 逾時語意：逐頻道檢查本來就會全數跳過），
      // 直接結算並省掉 fetchActiveSessions（每 chunk 最多 30 秒，
      // 會越過看門狗、拋錯還把 partial 變 failure）。每頻道恰一
      // 出口：查詢失敗計 skipped，其餘全計 timeoutSkipped，
      // warn 的已處理 = checked - skipped - timeoutSkipped = 0。
      runStats.timeoutSkipped = result.checked - result.skipped;
      return;
    }

    // 4. 分批查詢所有 active sessions
    runStats.stage = "讀取進行中場次";
    const channelIds = channels.map((c) => c.id);
    const activeSessions = await this.fetchActiveSessions(channelIds);
    const activeSessionMap = new Map(activeSessions.map((s) => [s.channelId, s]));

    // 5. 處理每個頻道的狀態變化（並行處理，限制並發數）
    // 優化：並發上限可調，預設提升以降低排程延遲
    const envLimit = readEnv("STREAM_STATUS_CONCURRENCY_LIMIT");
    const defaultLimit = process.env.NODE_ENV === "production" ? 2 : 4;
    const CONCURRENCY_LIMIT = envLimit ?? defaultLimit;

    const ctx: ChannelProcessContext = {
      result,
      runStats,
      isTimedOut,
      sampleThisRun,
      liveStreamMap,
      activeSessionMap,
      failedChannelIdSet,
    };
    runStats.stage = "逐頻道處理";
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
    runStats: StreamStatusRunStats,
    isTimedOut: () => boolean
  ): Promise<{
    liveStreamMap: Map<string, LiveStreamInfo>;
    failedChannelIdSet: Set<string>;
    truncated: boolean;
  }> {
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
      truncated,
      lastError: fetchError,
    } = await this.fetchStreamStatuses(staleTwitchChannelIds, isTimedOut);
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
          `需補抓的 ${staleTwitchChannelIds.length} 個頻道查詢全部失敗，這些頻道狀態保持不變` +
            `（degraded）；另 ${channels.length - staleTwitchChannelIds.length} 個近期快照頻道照常處理`
        );
      } else {
        logger.warn("JOB", `開播狀態查詢失敗，跳過 ${failedChannelIds.length} 個頻道`);
      }
    }

    logger.debug(
      "JOB",
      `正在監控 ${channels.length} 個頻道，使用 ${channels.length - staleTwitchChannelIds.length} 個近期快照，補抓 ${staleTwitchChannelIds.length} 個頻道，發現 ${liveStreamMap.size} 個直播中`
    );

    return { liveStreamMap, failedChannelIdSet, truncated };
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
      // YL：已被 cleanup 等其他路徑結束時 ended=false，不可計入
      if (await this.endStreamSession(activeSession, pendingStartedAt, channel)) {
        result.endedSessions++;
      }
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
    const { result, runStats } = ctx;
    // YL：建 session 結果決定計數——停用中止不計 online/newSessions
    // （online 是「監控中且開播」，已停用下一輪連 checked 都不進），
    // 重開舊場計 reopenedSessions、沿用仍開著的只計 online。
    const applyCreateOutcome = (outcome: CreateSessionOutcome): boolean => {
      if (outcome === "aborted") {
        runStats.abortedUnmonitored++;
        return false;
      }
      if (outcome === "created") result.newSessions++;
      if (outcome === "reopened") result.reopenedSessions++;
      return true;
    };
    if (!activeSession) {
      // 新開播：建立 session
      if (STREAM_STATUS_WRITES_SESSION) {
        if (!applyCreateOutcome(await this.createStreamSession(channel, stream))) return;
      }
      result.online++;
    } else if (STREAM_STATUS_WRITES_SESSION && this.isDifferentStream(activeSession, stream)) {
      // 兩次輪詢間下播又重開台時，不得把新場次併入舊 session。
      // 舊 session 以新場次的 startedAt 結束（真實下播時間必早於此），再建新 session。
      // authority 非 job（eventsub）時不寫 session，落到下方既有分支。
      if (await this.endStreamSession(activeSession, stream.startedAt, channel)) {
        result.endedSessions++;
      }
      if (!applyCreateOutcome(await this.createStreamSession(channel, stream))) return;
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
    // YL：唯讀查詢加逾時，永不返回時只讓本頻道計 failure，
    // 不卡住整輪 isRunning（被放棄的讀取之後不會寫入）。
    const current = await withTimeout(
      prisma.channel.findUnique({
        where: { id: channel.id },
        select: { isLive: true, currentStreamStartedAt: true },
      }),
      API_TIMEOUT_MS.LONG,
      "channel recheck timed out"
    );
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
        if (await this.endStreamSession(activeSession, restartedAt, channel)) {
          result.endedSessions++;
        }
      }
      result.online++;
      return;
    }
    // 已下播：結束 session (直接使用 activeSession 物件)
    let ended = false;
    if (STREAM_STATUS_WRITES_SESSION) {
      ended = await this.endStreamSession(activeSession, undefined, channel);
    }
    // 釋放 listener slot
    await chatListenerManager.stopListening(channel.channelName);
    if (ended) {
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
    // YL：唯讀查詢加逾時（見 JOB_STUCK_MS 註解）
    const channels = (await withTimeout(
      prisma.channel.findMany({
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
      }),
      API_TIMEOUT_MS.LONG,
      "getActiveChannels timed out"
    )) as MonitoredChannel[];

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
   *
   * YR：批次間與重試前檢查逾時旗標——每批失敗約 31 秒（Helix 15 秒
   * 逾時 + 1 秒 + 重試 15 秒），不檢查時約 8 個失敗批次就超 4 分鐘
   * 逾時、逼近 4.5 分鐘看門狗。逾時後抓到的資料本來就不會被處理，
   * 直接截斷（truncated）由 doExecute 結算；重試前已逾時者該批計
   * failed（第一次查詢確實失敗、保留原錯誤），不計逾時跳過。
   */
  private async fetchStreamStatuses(
    twitchChannelIds: string[],
    isTimedOut: () => boolean
  ): Promise<{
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
    truncated: boolean;
    lastError: unknown;
  }> {
    if (twitchChannelIds.length === 0) {
      return { streams: [], failedChannelIds: [], truncated: false, lastError: undefined };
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
    let truncated = false;
    let lastError: unknown;

    // 分批查詢 (每批最多 100 個)
    for (let i = 0; i < twitchChannelIds.length; i += MAX_CHANNELS_PER_BATCH) {
      // YR：批次間逾時檢查，剩餘批次不再抓（見上方說明）
      if (isTimedOut()) {
        truncated = true;
        break;
      }
      const batch = twitchChannelIds.slice(i, i + MAX_CHANNELS_PER_BATCH);

      try {
        const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
        allStreams.push(...streams);
      } catch (error) {
        logger.warn("JOB", `批次查詢失敗（${i}-${i + batch.length}），1 秒後重試一次`, error);
        let retryAbandoned = false;
        try {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          // YR：等待期間已逾時就放棄重試，該批計 failed（見上方說明）
          if (isTimedOut()) {
            retryAbandoned = true;
            throw error;
          }
          const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
          allStreams.push(...streams);
        } catch (retryError) {
          lastError = retryError;
          logger.error(
            "JOB",
            retryAbandoned
              ? `批次查詢失敗且已逾時，放棄重試，跳過 ${batch.length} 個頻道`
              : `批次查詢重試失敗，跳過 ${batch.length} 個頻道`,
            retryError
          );
          failedChannelIds.push(...batch);
        }
      }

      // 記憶體/CPU 優化：僅在記憶體壓力高時短暫休息
      if (i + MAX_CHANNELS_PER_BATCH < twitchChannelIds.length && memoryMonitor.isNearLimit()) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    return { streams: allStreams, failedChannelIds, truncated, lastError };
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
      const activeSessions = (await withTimeout(
        prisma.streamSession.findMany({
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
        }),
        API_TIMEOUT_MS.LONG,
        "fetchActiveSessions timed out"
      )) as ActiveStreamSession[];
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
  ): Promise<CreateSessionOutcome> {
    let outcome: CreateSessionOutcome = "created";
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
          select: { id: true, twitchStreamId: true, peakViewers: true, endedAt: true },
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
        // YL：endedAt 有值才是重開；仍開著的是沿用（如 shared 模式
        // EventSub 已先建場），不可誤報重開/新場次。
        outcome = !reusableExisting
          ? "created"
          : reusableExisting.endedAt
            ? "reopened"
            : "alreadyOpen";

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
      return "aborted";
    }
    await this.invalidateSessionCaches(channel.id, channel.streamerId);
    if (outcome === "created") {
      logger.info("JOB", `新開播：${channel.channelName} - ${stream.title}`);
    } else if (outcome === "reopened") {
      logger.info("JOB", `恢復開播（session 重新開啟）：${channel.channelName} - ${stream.title}`);
    } else {
      logger.debug("JOB", `沿用已開啟 session：${channel.channelName} - ${stream.title}`);
    }
    return outcome;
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

  /** 回傳本次是否真的結束（已被其他路徑結束時 false，YL 計數用）。 */
  private async endStreamSession(
    activeSession: { id: string; startedAt: Date },
    endedAtOverride?: Date,
    channel?: { id: string; streamerId?: string | null }
  ): Promise<boolean> {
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
    return result.ended;
  }
}

// 匯出單例
export const streamStatusJob = new StreamStatusJob();
