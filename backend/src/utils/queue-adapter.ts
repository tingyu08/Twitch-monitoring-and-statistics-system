import {
  Queue,
  UnrecoverableError,
  Worker,
  type ConnectionOptions,
  type Job,
  type JobsOptions,
} from "bullmq";
import type { RedisOptions } from "ioredis";
import { createThrottledBullMQErrorHandler } from "./bullmq-error-logger";
import { hashLogId } from "./log-hash";
import { logger } from "./logger";
import { omitUndefined } from "./omit-undefined";
import { MemoryQueue } from "./memory-queue";
import { isNonRetryableError } from "./non-retryable-error";
import { getBullMQConnectionOptions } from "./redis-client";
import { withTimeout } from "./timeout.utils";

// producer（Queue）連線指令逾時。主快取 client 是 2 秒；
// 入列路徑序列跑 getJobCounts+add，前端預設 15 秒中止，
// 5 秒使最壞約 10 秒仍回得了錯誤；cron 序列入列每台失敗
// 耗一次逾時，5 秒約 240 台才撞 sync-subscriptions 20 分看門狗。
// 只設在 Queue 建構子：Worker 展開的是原始 connection，
// 不繼承——blocking BZPOPMIN 最長 block 10 秒，commandTimeout
// 會誤殺；Worker 非阻塞連線完成回寫逾時結果不明、可能觸發
// 重跑改重試語意，同樣不設，靠 oldestActiveMs 告警覆蓋。
const PRODUCER_COMMAND_TIMEOUT_MS = 5000;
// Redis 從啟動就連不上時，BullMQ 先等 ready 才送指令，
// commandTimeout 與 enableOfflineQueue:false 都救不了（實測
// getJobCounts 無限等）。add/getStatus 前先等 ready 並設上限；
// 連上後 waitUntilReady 立即 resolve，閘門逾時不毒化連線，
// Redis 恢復後下一次呼叫照常。
const READY_GATE_TIMEOUT_MS = 5000;

/**
 * 佇列 processor 的嘗試資訊：只有最後一次失敗才該把工作標成 failed
 * （例如資料匯出）。不需要的 processor 可忽略第二個參數。
 */
export interface QueueAttemptInfo {
  isFinalAttempt: boolean;
}

export type QueueProcessor<T> = (data: T, attempt: QueueAttemptInfo) => Promise<void>;

export interface QueueStatus {
  queued: number;
  processing: number;
  total: number;
  failed?: number;
  oldestWaitingMs?: number;
  /**
   * 最久 active job 已執行毫秒（無 active 為 0）。processor
   * 卡住但 process 活著時 BullMQ lock 持續續約、stalled 偵測
   * 抓不到，waiting 年齡在無人排隊時也不告警——active 年齡是
   * 這種卡住唯一可見訊號。
   */
  oldestActiveMs?: number;
  avgCompletedMs?: number;
  p95CompletedMs?: number;
  failedRatioPercent?: number;
}

export type QueueFailedJob = {
  id: string;
  name: string;
  failedReason: string;
  attemptsMade: number;
  timestamp: number;
};

export type QueueDiagnostics = {
  status: QueueStatus;
  failedJobs: QueueFailedJob[];
};

export interface QueueAdapter<T> {
  process(processor: QueueProcessor<T>): void;
  /**
   * 入列。回傳 jobId；backlog 超過上限被拒時回 null。
   * 連線／入列錯誤一律 throw，與 backlog 拒絕區分——呼叫端不可把
   * 整批遺失誤記成佇列已滿（data-export 與 revenue-sync 行為統一）。
   */
  add(data: T, priority?: number): Promise<string | null>;
  getStatus(): Promise<QueueStatus>;
  getDiagnostics(limit?: number): Promise<QueueDiagnostics>;
  shutdown(): Promise<void>;
}

export interface QueueAdapterConfig<T> {
  /** BullMQ queue 名稱（Redis key 前綴的一部分，不可任意改）。 */
  queueName: string;
  /** log 標籤。 */
  logName: string;
  concurrency: number;
  /** BullMQ attempts（總嘗試次數）；記憶體佇列 maxRetries = attempts - 1。 */
  attempts: number;
  retryDelayMs: number;
  removeOnComplete: JobsOptions["removeOnComplete"];
  removeOnFail: JobsOptions["removeOnFail"];
  /** 記憶體佇列上限（未設或無效 REDIS_URL 時的 fallback）。 */
  memoryMaxQueueSize: number;
  /** BullMQ backlog 上限，超過拒絕入列（回 null）。 */
  maxQueuedJobs: number;
  /** 由 payload 組 jobId（同時作為 BullMQ job name）。 */
  buildJobId: (data: T) => string;
  /** true 時 jobId 同時設為 BullMQ jobId 做去重（同 id 不重複入列）。 */
  dedupeByJobId?: boolean;
  /**
   * true 時不可重試錯誤轉 UnrecoverableError 停止重試。
   * 資料匯出不可開：processor 靠 isFinalAttempt 標 failed，
   * 提早放棄會讓匯出永遠停在 pending。
   */
  convertNonRetryable?: boolean;
}

export function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index] ?? 0;
}

export class MemoryQueueAdapter<T> implements QueueAdapter<T> {
  private readonly queue: MemoryQueue<T>;
  // 進行中 processor 的開始時間（oldestActiveMs 用）。
  // MemoryQueue 本身不暴露 active 年齡，adapter 包一層追蹤，
  // 不必動 memory-queue.ts。waiting 年齡此模式仍無（殘餘）。
  private readonly activeStartedAt = new Map<number, number>();
  private activeSeq = 0;

  constructor(private readonly config: QueueAdapterConfig<T>) {
    this.queue = new MemoryQueue<T>({
      concurrency: config.concurrency,
      maxRetries: config.attempts - 1,
      maxQueueSize: config.memoryMaxQueueSize,
      retryDelayMs: config.retryDelayMs,
    });
  }

  process(processor: QueueProcessor<T>): void {
    // 記憶體佇列以 retries/maxRetries 判斷最後一次嘗試。
    this.queue.process(async (data, { retries, maxRetries }) => {
      const token = ++this.activeSeq;
      this.activeStartedAt.set(token, Date.now());
      try {
        await processor(data, { isFinalAttempt: retries >= maxRetries });
      } finally {
        this.activeStartedAt.delete(token);
      }
    });
  }

  async add(data: T, priority: number = 0): Promise<string | null> {
    return this.queue.add(data, priority);
  }

  async getStatus(): Promise<QueueStatus> {
    const status = this.queue.getStatus();
    const oldestActiveMs =
      this.activeStartedAt.size > 0
        ? Math.max(0, Date.now() - Math.min(...this.activeStartedAt.values()))
        : 0;
    return {
      queued: status.queued,
      processing: status.processing,
      total: status.total,
      oldestActiveMs,
    };
  }

  async getDiagnostics(): Promise<QueueDiagnostics> {
    const status = await this.getStatus();
    return { status, failedJobs: [] };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

export class BullMQQueueAdapter<T> implements QueueAdapter<T> {
  private readonly queue: Queue<T, unknown, string, T, unknown, string>;
  private worker: Worker<T, unknown, string> | null = null;

  constructor(
    private readonly config: QueueAdapterConfig<T>,
    private readonly connection: RedisOptions
  ) {
    this.queue = new Queue<T, unknown, string, T, unknown, string>(config.queueName, {
      // commandTimeout 只加 producer 連線（見檔頭常數註解）；
      // Worker 展開 this.connection 原始選項，不繼承此值。
      // ioredis 在依賴樹有兩份副本，型別身分不同；值本身是純
      // 連線選項物件，邊界以 BullMQ 的 ConnectionOptions 收。
      connection: {
        ...omitUndefined<RedisOptions>(connection),
        commandTimeout: PRODUCER_COMMAND_TIMEOUT_MS,
      } as ConnectionOptions,
      defaultJobOptions: omitUndefined<JobsOptions>({
        attempts: config.attempts,
        backoff: { type: "exponential", delay: config.retryDelayMs },
        removeOnComplete: config.removeOnComplete,
        removeOnFail: config.removeOnFail,
      }),
    });
    // 掛 error listener 走 logger 並節流（同類錯誤每分鐘一次）
    this.queue.on("error", createThrottledBullMQErrorHandler(config.logName, "Queue"));
  }

  process(processor: QueueProcessor<T>): void {
    if (this.worker) return;

    const { config } = this;
    this.worker = new Worker<T, unknown, string>(
      config.queueName,
      // attemptsMade 是「先前已失敗的次數」（失敗後才 +1），
      // 所以本次是第 attemptsMade + 1 次；達到 opts.attempts 即最後一次。
      async (job: { data: T; attemptsMade: number; opts: JobsOptions }) => {
        try {
          await processor(job.data, {
            isFinalAttempt: (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1),
          });
        } catch (error) {
          // 不可重試錯誤轉 UnrecoverableError，BullMQ 不再重試
          if (config.convertNonRetryable && isNonRetryableError(error)) {
            throw new UnrecoverableError(
              error instanceof Error ? error.message : "Non-retryable error"
            );
          }
          throw error;
        }
      },
      {
        // producer 連線為 maxRetriesPerRequest:1 / offline queue 關閉，
        // Worker 需阻塞式長輪詢，必須覆寫回 BullMQ 要求的設定。
        connection: {
          ...omitUndefined<RedisOptions>(this.connection),
          maxRetriesPerRequest: null,
          enableOfflineQueue: true,
        } as ConnectionOptions,
        concurrency: config.concurrency,
      }
    );

    this.worker.on("failed", (job: { id?: string } | undefined, error: unknown) => {
      logger.error(config.logName, `Job failed: ${job?.id || "unknown"}`, error);
    });
    // stalled 只記 warn 不改預設（lockDuration/stalledInterval
    // 30 秒、maxStalledCount 1）。lock 由獨立 timer 續約，processor
    // 卡住但 process 活著時不會 stalled；stalled 代表 process 死亡/
    // event loop 阻塞/Redis 斷線致 lock 過期，job 已被移回 waiting
    // 或達上限標 failed。部署重啟後出現一次屬正常。jobId 可能含
    // streamerId（revenue 去重 id），只記 hash。
    this.worker.on("stalled", (jobId: string) => {
      logger.warn(
        config.logName,
        `Job stalled（lock 過期，已移回 waiting 或標 failed）: job=${hashLogId(jobId)}`
      );
    });
    // Worker 未掛 error listener 時 BullMQ 直接 console.error，繞過 logger
    this.worker.on("error", createThrottledBullMQErrorHandler(config.logName, "Worker"));
  }

  /**
   * 等 Queue 連線 ready 並設上限（見 READY_GATE_TIMEOUT_MS
   * 註解）。逾時 throw TimeoutError，呼叫端比照連線錯誤處理；
   * 指令尚未送出，不會有「逾時但其實已入列」的不確定性。
   */
  private async ensureQueueReady(): Promise<void> {
    await withTimeout(
      this.queue.waitUntilReady(),
      READY_GATE_TIMEOUT_MS,
      `${this.config.logName} queue connection not ready within ${READY_GATE_TIMEOUT_MS}ms`
    );
  }

  async add(data: T, priority: number = 0): Promise<string | null> {
    const { config } = this;
    const jobId = config.buildJobId(data);
    const options: JobsOptions = {
      priority: Math.max(1, 10 - priority),
      ...(config.dedupeByJobId ? { jobId } : {}),
    };

    try {
      await this.ensureQueueReady();
      const counts = await this.queue.getJobCounts(
        "waiting",
        "delayed",
        "active",
        "prioritized",
        "waiting-children"
      );
      const queued =
        (counts.waiting || 0) +
        (counts.delayed || 0) +
        (counts.prioritized || 0) +
        (counts["waiting-children"] || 0);

      if (queued >= config.maxQueuedJobs) {
        logger.warn(
          config.logName,
          `Queue backlog too high (${queued}/${config.maxQueuedJobs}), rejected ${jobId}`
        );
        return null;
      }

      // BullMQ 的 ExtractNameType 對泛型 T 無法推導，job name 固定為 string
      await (this.queue.add as (name: string, data: T, options: JobsOptions) => Promise<unknown>)(
        jobId,
        data,
        options
      );
      return jobId;
    } catch (error) {
      // 連線錯誤往外丟，與 backlog 拒絕（null）區分，
      // 否則整批遺失卻被記成佇列已滿、job 還記成功
      logger.error(config.logName, "Failed to enqueue job", error);
      throw error;
    }
  }

  async getStatus(): Promise<QueueStatus> {
    await this.ensureQueueReady();
    const counts = await this.queue.getJobCounts(
      "active",
      "completed",
      "delayed",
      "failed",
      "paused",
      "prioritized",
      "waiting",
      "waiting-children"
    );

    const queued =
      (counts.waiting || 0) +
      (counts.delayed || 0) +
      (counts.paused || 0) +
      (counts.prioritized || 0) +
      (counts["waiting-children"] || 0);

    const processing = counts.active || 0;

    const waitingJobs = await this.queue.getJobs(["waiting", "prioritized"], 0, 29, true);
    const oldestWaitingMs =
      waitingJobs.length > 0
        ? Date.now() - Math.min(...waitingJobs.map((job) => job.timestamp || Date.now()))
        : 0;

    // active 年齡只在有 active 時多查一次（processedOn 為
    // 本次嘗試開始時間，重試會更新）。涵蓋其他實例的 worker。
    let oldestActiveMs = 0;
    if (processing > 0) {
      const activeJobs = await this.queue.getJobs(["active"], 0, 49, true);
      const processedOnValues = activeJobs
        .map((job) => job.processedOn)
        .filter((v): v is number => typeof v === "number" && v > 0);
      if (processedOnValues.length > 0) {
        oldestActiveMs = Math.max(0, Date.now() - Math.min(...processedOnValues));
      }
    }

    const completedJobs = await this.queue.getJobs(["completed"], 0, 49, true);
    const durations = completedJobs
      .map((job) => {
        if (!job.processedOn || !job.finishedOn) return null;
        return Math.max(0, job.finishedOn - job.processedOn);
      })
      .filter((v): v is number => typeof v === "number");

    const avgCompletedMs =
      durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : 0;
    const p95CompletedMs = durations.length > 0 ? Math.round(percentile(durations, 0.95)) : 0;
    const completedCount = counts.completed || 0;
    const failedCount = counts.failed || 0;
    const failedRatioPercent =
      completedCount + failedCount > 0
        ? Math.round((failedCount / (completedCount + failedCount)) * 10000) / 100
        : 0;

    return {
      queued,
      processing,
      total: queued + processing,
      failed: counts.failed || 0,
      oldestWaitingMs,
      oldestActiveMs,
      avgCompletedMs,
      p95CompletedMs,
      failedRatioPercent,
    };
  }

  async getDiagnostics(limit: number = 20): Promise<QueueDiagnostics> {
    const status = await this.getStatus();
    const jobs = await this.queue.getJobs(["failed"], 0, Math.max(0, limit - 1), true);
    const failedJobs: QueueFailedJob[] = jobs.map((job: Job<T, unknown, string>) => ({
      id: String(job.id),
      name: job.name,
      failedReason: job.failedReason || "unknown",
      attemptsMade: job.attemptsMade,
      timestamp: job.timestamp,
    }));

    return { status, failedJobs };
  }

  async shutdown(): Promise<void> {
    await Promise.all([
      this.worker?.close().catch((): undefined => undefined),
      this.queue.close().catch((): undefined => undefined),
    ]);
    this.worker = null;
  }
}

/**
 * 依 REDIS_URL 是否設定建立佇列 adapter：有設定且 URL 有效用
 * BullMQ（連不上時入列失敗，不退回記憶體），未設或無效才用記憶體
 * 佇列。兩種 adapter 的入列失敗行為一致
 * （backlog 滿回 null、連線錯誤 throw）。
 */
export function createQueueAdapter<T>(config: QueueAdapterConfig<T>): QueueAdapter<T> {
  const connection = getBullMQConnectionOptions();
  if (!connection) {
    logger.info(config.logName, "使用記憶體內佇列 adapter");
    return new MemoryQueueAdapter(config);
  }

  logger.info(config.logName, "Using BullMQ queue adapter");
  return new BullMQQueueAdapter(config, connection);
}
