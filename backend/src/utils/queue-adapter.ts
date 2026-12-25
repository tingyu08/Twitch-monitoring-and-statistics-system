import { Queue, UnrecoverableError, Worker, type JobsOptions } from "bullmq";
import type { RedisOptions } from "ioredis";
import { createThrottledBullMQErrorHandler } from "./bullmq-error-logger";
import { logger } from "./logger";
import { MemoryQueue } from "./memory-queue";
import { isNonRetryableError } from "./non-retryable-error";
import { getBullMQConnectionOptions } from "./redis-client";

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
  overflowPersisted?: number;
  overflowRecovered?: number;
  failed?: number;
  oldestWaitingMs?: number;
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
  /** 記憶體佇列上限（Redis 不可用時的 fallback）。 */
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
  /** status 是否帶 overflowPersisted/overflowRecovered（revenue-sync 用）。 */
  includeOverflowCounters?: boolean;
}

export function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

export class MemoryQueueAdapter<T> implements QueueAdapter<T> {
  private readonly queue: MemoryQueue<T>;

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
    this.queue.process((data, { retries, maxRetries }) =>
      processor(data, { isFinalAttempt: retries >= maxRetries })
    );
  }

  async add(data: T, priority: number = 0): Promise<string | null> {
    return this.queue.add(data, priority);
  }

  async getStatus(): Promise<QueueStatus> {
    const status = this.queue.getStatus();
    if (this.config.includeOverflowCounters) {
      return status;
    }
    return {
      queued: status.queued,
      processing: status.processing,
      total: status.total,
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
  private readonly queue: Queue<T, unknown, string>;
  private worker: Worker<T, unknown, string> | null = null;

  constructor(
    private readonly config: QueueAdapterConfig<T>,
    private readonly connection: RedisOptions
  ) {
    this.queue = new Queue<T, unknown, string>(config.queueName, {
      connection,
      defaultJobOptions: {
        attempts: config.attempts,
        backoff: { type: "exponential", delay: config.retryDelayMs },
        removeOnComplete: config.removeOnComplete,
        removeOnFail: config.removeOnFail,
      },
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
          ...this.connection,
          maxRetriesPerRequest: null,
          enableOfflineQueue: true,
        },
        concurrency: config.concurrency,
      }
    );

    this.worker.on("failed", (job: { id?: string } | undefined, error: unknown) => {
      logger.error(config.logName, `Job failed: ${job?.id || "unknown"}`, error);
    });
    // Worker 未掛 error listener 時 BullMQ 直接 console.error，繞過 logger
    this.worker.on("error", createThrottledBullMQErrorHandler(config.logName, "Worker"));
  }

  async add(data: T, priority: number = 0): Promise<string | null> {
    const { config } = this;
    const jobId = config.buildJobId(data);
    const options: JobsOptions = {
      priority: Math.max(1, 10 - priority),
      ...(config.dedupeByJobId ? { jobId } : {}),
    };

    try {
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
      ...(this.config.includeOverflowCounters
        ? { overflowPersisted: 0, overflowRecovered: 0 }
        : {}),
      failed: counts.failed || 0,
      oldestWaitingMs,
      avgCompletedMs,
      p95CompletedMs,
      failedRatioPercent,
    };
  }

  async getDiagnostics(limit: number = 20): Promise<QueueDiagnostics> {
    const status = await this.getStatus();
    const jobs = await this.queue.getJobs(["failed"], 0, Math.max(0, limit - 1), true);
    const failedJobs: QueueFailedJob[] = jobs.map((job) => ({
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
 * 依 Redis 是否可用建立佇列 adapter：有 REDIS_URL 用 BullMQ，
 * 否則退回記憶體佇列。兩種 adapter 的入列失敗行為一致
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
