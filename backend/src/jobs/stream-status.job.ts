/**
 * Stream Status Job
 * 定時檢查實況主開播狀態並更新資料庫
 *
 * Story 3.3: 定時資料抓取與 EventSub 整合
 *
 * AEG 拆分：本檔為 facade，保留排程/執行/看門狗/結算與編排；
 * 型別見 stream-status.types、常數見 stream-status-config、
 * 抓取見 stream-status-fetch、session 寫入見 stream-status-sessions、
 * 逐頻道處理見 stream-status-handlers。公開 API 不變。
 */

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { logger } from "../utils/logger";
import { awaitCronJitter, stopCronTask } from "../utils/cron-task";
import { memoryMonitor } from "../utils/memory-monitor";
import { METRIC_SAMPLE_MINUTES } from "../services/stream-session.service";
import { readEnv } from "../config/env-schema";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";
import {
  CRON_JITTER_MAX_MS,
  JOB_CIRCUIT_BREAKER_NAME,
  JOB_STUCK_MS,
  JOB_TIMEOUT_MS,
  STREAM_STATUS_CRON,
} from "./stream-status-config";
import { collectLiveStreams, fetchActiveSessions, getActiveChannels } from "./stream-status-fetch";
import { processChannelStatus, runWithConcurrency } from "./stream-status-handlers";
import { emptyStreamStatusResult } from "./stream-status.types";
import type {
  ChannelProcessContext,
  StreamStatusResult,
  StreamStatusRunStats,
} from "./stream-status.types";

export type { StreamStatusResult } from "./stream-status.types";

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
      await awaitCronJitter(CRON_JITTER_MAX_MS);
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

    // 降低 stream_metrics 寫入頻率（METRIC_SAMPLE_MINUTES 預設每 10 分鐘
    // 採樣一次，與結束場次上限門檻共用 stream-session.service 常數）。
    // 採樣判斷以本輪觸發時間算一次，傳給每個頻道。原本在
    // updateStreamSession 內各自取分鐘數，頻道多時排後面的處理時已跨過
    // 採樣分鐘，永遠採不到 metric。
    const sampleThisRun =
      METRIC_SAMPLE_MINUTES <= 1 || new Date().getMinutes() % METRIC_SAMPLE_MINUTES === 0;

    // 2. 獲取所有需要監控的頻道
    runStats.stage = "讀取監控頻道";
    const channels = await getActiveChannels();
    result.checked = channels.length;

    if (channels.length === 0) {
      logger.debug("JOB", "沒有需要監控的頻道");
      return;
    }

    // 3. 批次查詢開播狀態（skipped/degraded/lastError 在此就地寫入）
    runStats.stage = "查詢開播狀態";
    const { liveStreamMap, failedChannelIdSet, truncated } = await collectLiveStreams(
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
    const activeSessions = await fetchActiveSessions(channelIds);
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
    const tasks = channels.map((channel) => () => processChannelStatus(channel, ctx));

    // 執行並發控制
    await runWithConcurrency(tasks, CONCURRENCY_LIMIT);

    // 6. 執行後觸發 GC（如果記憶體使用較高）
    if (memoryMonitor.isNearLimit() && global.gc) {
      global.gc();
    }
  }
}

// 匯出單例
export const streamStatusJob = new StreamStatusJob();
