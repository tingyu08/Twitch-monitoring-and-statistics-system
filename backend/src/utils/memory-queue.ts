/**
 * 輕量級記憶體佇列
 *
 * 簡單的程序內佇列系統
 * - 支援優先級排序
 * - 併發控制
 * - 重試機制
 * - 最大佇列大小限制
 */

import { logger } from "./logger";
import { isNonRetryableError } from "./non-retryable-error";

export interface QueueJob<T = unknown> {
  id: string;
  data: T;
  priority: number;
  retries: number;
  createdAt: Date;
}

export interface QueueOptions {
  concurrency?: number;
  maxRetries?: number;
  maxQueueSize?: number;
  retryDelayMs?: number;
}

/**
 * processor 第二個參數帶目前重試次數，讓呼叫端能判斷
 * 這次是不是最後一次嘗試（retries >= maxRetries）。只看第一個參數的既有
 * processor 不受影響。
 */
export interface JobAttemptContext {
  retries: number;
  maxRetries: number;
}

type JobProcessor<T> = (data: T, context: JobAttemptContext) => Promise<void>;

export class MemoryQueue<T = unknown> {
  private queue: QueueJob<T>[] = [];
  private retryQueue: Array<{ executeAt: number; job: QueueJob<T> }> = [];
  private retryTimer: NodeJS.Timeout | null = null;
  private processing = 0;
  private processor: JobProcessor<T> | null = null;
  private jobIdCounter = 0;

  private readonly concurrency: number;
  private readonly maxRetries: number;
  private readonly maxQueueSize: number;
  private readonly retryDelayMs: number;

  constructor(options: QueueOptions = {}) {
    this.concurrency = options.concurrency ?? 2;
    this.maxRetries = options.maxRetries ?? 2;
    this.maxQueueSize = options.maxQueueSize ?? 50;
    this.retryDelayMs = options.retryDelayMs ?? 5000;
  }

  /**
   * 設定任務處理器
   */
  process(processor: JobProcessor<T>): void {
    this.processor = processor;
    // 開始處理佇列中的任務
    this.tick();
  }

  private createJob(data: T, priority: number): QueueJob<T> {
    return {
      id: `job_${++this.jobIdCounter}`,
      data,
      priority,
      retries: 0,
      createdAt: new Date(),
    };
  }

  private enqueueJob(job: QueueJob<T>): boolean {
    if (this.queue.length >= this.maxQueueSize) {
      return false;
    }

    const insertIndex = this.queue.findIndex((queued) => queued.priority < job.priority);
    if (insertIndex === -1) {
      this.queue.push(job);
    } else {
      this.queue.splice(insertIndex, 0, job);
    }

    return true;
  }

  private scheduleRetry(job: QueueJob<T>): void {
    // 指數退避（比照 BullMQ），retries 已先遞增
    const delay = this.retryDelayMs * 2 ** Math.max(0, job.retries - 1);
    const executeAt = Date.now() + delay;
    const insertIndex = this.retryQueue.findIndex((retryItem) => retryItem.executeAt > executeAt);

    const retryItem = { executeAt, job };
    if (insertIndex === -1) {
      this.retryQueue.push(retryItem);
    } else {
      this.retryQueue.splice(insertIndex, 0, retryItem);
    }

    // 指數退避下新重試可能最早到期，已有計時器要重設對準它
    if (insertIndex === 0 && this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.armRetryTimer();
  }

  private armRetryTimer(): void {
    if (this.retryTimer || this.retryQueue.length === 0) {
      return;
    }

    const nextExecuteAt = this.retryQueue[0]?.executeAt ?? Date.now();
    const delayMs = Math.max(0, nextExecuteAt - Date.now());

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.processRetryQueue().catch((err) =>
        logger.warn("MemoryQueue", "processRetryQueue failed in timer callback", err)
      );
    }, delayMs);

    if (this.retryTimer.unref) {
      this.retryTimer.unref();
    }
  }

  private async processRetryQueue(): Promise<void> {
    const now = Date.now();

    // Find the boundary index where executeAt > now
    let boundaryIndex = 0;
    while (boundaryIndex < this.retryQueue.length) {
      const item = this.retryQueue[boundaryIndex];
      if (!item || item.executeAt > now) break;
      boundaryIndex++;
    }

    if (boundaryIndex === 0) {
      this.armRetryTimer();
      return;
    }

    // Batch extract due jobs (single splice instead of repeated shift)
    const dueItems = this.retryQueue.splice(0, boundaryIndex);
    const dueJobs = dueItems.map((item) => item.job);

    for (const job of dueJobs) {
      const retryJob: QueueJob<T> = {
        ...job,
        priority: job.priority - 1,
      };

      if (!this.enqueueJob(retryJob)) {
        logger.warn("MemoryQueue", `Retry queue full, dropping job ${retryJob.id}`);
      }
    }

    if (dueJobs.length > 0) {
      this.tick();
    }

    this.armRetryTimer();
  }

  /**
   * 新增任務到佇列
   * @returns 任務 ID 或 null（如果佇列已滿）
   */
  add(data: T, priority: number = 0): string | null {
    const job = this.createJob(data, priority);

    if (!this.enqueueJob(job)) {
      logger.warn("MemoryQueue", `Queue is full (${this.maxQueueSize} jobs). Job rejected.`);
      return null;
    }

    logger.debug("MemoryQueue", `Job ${job.id} added. Queue size: ${this.queue.length}`);

    // 嘗試處理
    this.tick();

    return job.id;
  }

  /**
   * 取得佇列狀態
   */
  getStatus(): {
    queued: number;
    processing: number;
    total: number;
  } {
    return {
      // 退避等待中的重試計入 queued（比照 BullMQ delayed）
      queued: this.queue.length + this.retryQueue.length,
      processing: this.processing,
      total: this.queue.length + this.retryQueue.length + this.processing,
    };
  }

  /**
   * 清空佇列
   */
  clear(): void {
    this.queue = [];
    this.retryQueue = [];
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    logger.debug("MemoryQueue", "Queue cleared");
  }

  /**
   * 處理佇列中的任務
   */
  private tick(): void {
    if (!this.processor) {
      return;
    }

    // 檢查是否可以處理更多任務
    const slotsAvailable = this.concurrency - this.processing;
    if (slotsAvailable <= 0 || this.queue.length === 0) return;

    // Batch dequeue: single splice instead of repeated shift
    const batchSize = Math.min(slotsAvailable, this.queue.length);
    const jobs = this.queue.splice(0, batchSize);

    for (const job of jobs) {
      this.processing++;
      this.processJob(job)
        .catch((err) => logger.warn("MemoryQueue", `processJob failed for job ${job.id}`, err))
        .finally(() => {
          this.processing--;
          // 處理完成後繼續檢查佇列
          this.tick();
        });
    }
  }

  /**
   * 處理單個任務
   */
  private async processJob(job: QueueJob<T>): Promise<void> {
    if (!this.processor) {
      logger.warn("MemoryQueue", `No processor set, skipping job ${job.id}`);
      return;
    }

    try {
      logger.debug("MemoryQueue", `Processing job ${job.id}...`);
      await this.processor(job.data, { retries: job.retries, maxRetries: this.maxRetries });
      logger.debug("MemoryQueue", `Job ${job.id} completed successfully`);
    } catch (error) {
      logger.error("MemoryQueue", `Job ${job.id} failed:`, error);

      // 檢查是否可以重試（不可重試錯誤直接放棄）
      if (isNonRetryableError(error)) {
        logger.error("MemoryQueue", `Job ${job.id} failed with non-retryable error. Giving up.`);
      } else if (job.retries < this.maxRetries) {
        job.retries++;
        logger.info(
          "MemoryQueue",
          `Job ${job.id} will retry (${job.retries}/${this.maxRetries}) in ${this.retryDelayMs * 2 ** Math.max(0, job.retries - 1)}ms`
        );
        this.scheduleRetry(job);
      } else {
        logger.error(
          "MemoryQueue",
          `Job ${job.id} failed after ${this.maxRetries} retries. Giving up.`
        );
      }
    }
  }
}

/**
 * Revenue Sync 專用佇列配置
 */
export interface RevenueSyncJobData {
  streamerId: string;
}
