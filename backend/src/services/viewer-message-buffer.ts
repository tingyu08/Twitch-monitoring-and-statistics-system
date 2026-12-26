import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { BufferedMessage } from "./viewer-message.types";

// ADM（rescore-2 #1）：自 viewer-message.repository 拆出，行為與原版完全相同。
// 訊息 buffer / retry buffer 與 flush 迴圈。flush 觸發、單批寫入與
// 溢出 log 經同步 callback 回到 facade 動態分派，編排行為不變。

// 批次寫入配置
const MESSAGE_BATCH_SIZE = 50;
const MESSAGE_BATCH_FLUSH_MS = 5000;
// XX：<50/非法退 3000 的 fallback 移至 env-schema（寬鬆+警告）。
export const MESSAGE_BATCH_MAX_SIZE = readEnv("VIEWER_MESSAGE_BUFFER_MAX");
const MESSAGE_BATCH_SOFT_THRESHOLD = Math.max(
  MESSAGE_BATCH_SIZE,
  Math.floor(MESSAGE_BATCH_MAX_SIZE * 0.8)
);
export const MESSAGE_BATCH_MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 250;
const RETRY_MAX_DELAY_MS = 5000;
const RETRY_JITTER_MS = 300;
const RETRY_BUFFER_MAX_SIZE = MESSAGE_BATCH_MAX_SIZE;

export interface MessageBufferDeps {
  isShuttingDown: () => boolean;
  requestFlush: () => Promise<void>;
  flushBatch: (batch: BufferedMessage[]) => Promise<boolean>;
  onOverflowDrop: () => void;
}

export class MessageBuffer {
  messageBuffer: BufferedMessage[] = [];
  retryBuffer: Array<{ message: BufferedMessage; readyAt: number }> = [];
  flushTimer: NodeJS.Timeout | null = null;
  flushInProgress = false;
  flushRequested = false;
  flushPromise: Promise<void> | null = null;
  messageDrainClosed = false;
  lateDropAfterDrainCount = 0;

  constructor(private deps: MessageBufferDeps) {}

  /**
   * 關機時把 retry buffer 的項目一次性搬進 messageBuffer（4）：
   * 不等 readyAt——關機後沒有「稍後」。只搬到 MESSAGE_BATCH_MAX_SIZE 為止；
   * 失敗的批次會經正常路徑重排（retryCount +1、新的 readyAt），
   * MESSAGE_BATCH_MAX_RETRIES 封頂，不會無限轉圈。
   */
  forcePromoteRetryMessages(): void {
    if (this.retryBuffer.length === 0) {
      return;
    }
    const room = MESSAGE_BATCH_MAX_SIZE - this.messageBuffer.length;
    if (room <= 0) {
      return;
    }
    const promoted = this.retryBuffer.splice(0, room);
    for (const entry of promoted) {
      this.messageBuffer.push(entry.message);
    }
  }

  enqueueMessage(message: BufferedMessage): void {
    // drain 已結束，buffer 不會再被 flush；明確丟棄並記錄，
    // 而不是放進 buffer 靜默遺失。已在 drainForShutdown 以進行中筆數計入 dropped。
    if (this.messageDrainClosed) {
      this.lateDropAfterDrainCount += 1;
      logger.warn(
        "ViewerMessage",
        `關機排水結束後才到達的訊息已丟棄（累計 ${this.lateDropAfterDrainCount} 筆，` +
          `channel=${message.channelName}）`
      );
      return;
    }

    if (this.messageBuffer.length >= MESSAGE_BATCH_SOFT_THRESHOLD && !this.flushInProgress) {
      this.deps
        .requestFlush()
        .catch((err) => logger.error("ViewerMessage", "高壓狀態下刷新訊息緩衝區失敗", err));
    }

    if (this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
      if (!this.flushInProgress) {
        this.deps
          .requestFlush()
          .catch((err) => logger.error("ViewerMessage", "訊息緩衝區滿載時刷新失敗", err));
      }

      /* istanbul ignore next - second capacity check depends on concurrent flush timing */
      if (this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
        this.messageBuffer.shift();
        this.deps.onOverflowDrop();
      }
    }

    this.messageBuffer.push(message);

    if (this.messageBuffer.length >= MESSAGE_BATCH_SIZE) {
      this.deps
        .requestFlush()
        .catch((err) => logger.error("ViewerMessage", "刷新訊息緩衝區失敗", err));
      return;
    }

    this.scheduleFlush();
  }

  scheduleFlush(): void {
    // 關機排水進行中不再重排 timer，行程都要退出了。
    if (this.deps.isShuttingDown() || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      // 先清 handle，否則 flush 進行中觸發後 scheduleFlush 永遠 return
      this.flushTimer = null;
      this.deps
        .requestFlush()
        .catch((err) => logger.error("ViewerMessage", "刷新訊息緩衝區失敗", err));
    }, MESSAGE_BATCH_FLUSH_MS);
    this.flushTimer.unref?.();
  }

  getRetryDelayMs(retryCount: number, maxDelayMs = RETRY_MAX_DELAY_MS): number {
    const expDelay = Math.min(RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryCount - 1), maxDelayMs);
    const jitter = Math.floor(Math.random() * RETRY_JITTER_MS);
    return expDelay + jitter;
  }

  enqueueRetryMessages(messages: BufferedMessage[]): void {
    const now = Date.now();
    for (const message of messages) {
      if (this.retryBuffer.length >= RETRY_BUFFER_MAX_SIZE) {
        this.retryBuffer.shift();
        this.deps.onOverflowDrop();
      }
      this.retryBuffer.push({
        message,
        // 暫時性錯誤退避上限 60 秒，DB 長期故障不每 5 秒重打
        readyAt:
          now +
          this.getRetryDelayMs(
            message.retryCount + (message.transientAttempts ?? 0),
            (message.transientAttempts ?? 0) > 0 ? 60_000 : RETRY_MAX_DELAY_MS
          ),
      });
    }
  }

  promoteReadyRetryMessages(): void {
    if (this.retryBuffer.length === 0 || this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
      return;
    }

    const now = Date.now();
    const pending: Array<{ message: BufferedMessage; readyAt: number }> = [];

    for (const entry of this.retryBuffer) {
      if (entry.readyAt <= now && this.messageBuffer.length < MESSAGE_BATCH_MAX_SIZE) {
        this.messageBuffer.push(entry.message);
      } else {
        pending.push(entry);
      }
    }

    this.retryBuffer = pending;
  }

  /**
   * flush 進行中時回傳飛行中的 promise（而不是直接 return），
   * 關機排水才能等它跑完；新的一輪開始時才換 promise。
   */
  flushBuffers(): Promise<void> {
    if (this.flushInProgress) {
      this.flushRequested = true;
      return this.flushPromise ?? Promise.resolve();
    }

    this.flushInProgress = true;
    this.flushPromise = this.runFlushBuffers();
    return this.flushPromise;
  }

  async runFlushBuffers(): Promise<void> {
    this.flushRequested = false;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    try {
      while (true) {
        this.promoteReadyRetryMessages();
        if (this.messageBuffer.length === 0) {
          break;
        }

        const batch = this.messageBuffer.splice(0, MESSAGE_BATCH_SIZE);
        const success = await this.deps.flushBatch(batch);
        if (!success) {
          break;
        }
      }
    } finally {
      this.flushInProgress = false;
      if (this.messageBuffer.length > 0 || this.retryBuffer.length > 0 || this.flushRequested) {
        this.flushRequested = false;
        this.scheduleFlush();
      }
    }
  }
}
