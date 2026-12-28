import { prisma } from "../db/prisma";
import { ParsedMessage, RawChatMessage, MessageParser } from "../utils/message-parser";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { cacheManager } from "../utils/cache-manager";
import { isTransientDbError } from "../utils/db-errors";
import { createThrottledWarn } from "../utils/throttled-warn";
import { CacheKeys } from "../constants";
import {
  BUFFER_OVERFLOW_WARN_INTERVAL_MS,
  BufferedMessage,
  CACHE_NULL_SENTINEL,
  FlushBatchResult,
  MessageInput,
} from "./viewer-message.types";
import { buildMessageFingerprint, FingerprintTracker } from "./viewer-message-fingerprint";
import { resolveChannelIds, resolveViewerIds, ViewerLookupBatcher } from "./viewer-message-lookup";
import { WatchTimeRecalcQueue } from "./watch-time-recalc-queue";
import { registerWatchTimeRecalcWakeup } from "./watch-time-recalc-wakeup";
import { persistBatch } from "./viewer-message-persistence";
import { notifyViewerStatsAfterFlush } from "./viewer-message-notifier";
import {
  MessageBuffer,
  MESSAGE_BATCH_MAX_RETRIES,
  MESSAGE_BATCH_MAX_SIZE,
} from "./viewer-message-buffer";

// 原 2001 行單一 class 依職責拆分——
// viewer-message.types（共用型別）、viewer-message-fingerprint（去重）、
// viewer-message-lookup（lookup 微批次/解析）、watch-time-recalc-queue
// （重算待辦）、viewer-message-persistence（tx 寫入/post-commit）、
// viewer-message-buffer（buffer/retry/flush 迴圈）。本檔留 facade 編排
// （saveMessage/flushBatch/drainForShutdown）與公開 API，行為不變。
export { VIEWER_NULL_LOOKUP_TTL_SECONDS } from "./viewer-message-lookup";
export { WATCH_TIME_PENDING_MAX } from "./watch-time-recalc-queue";

// 類型守衛：檢查是否為 RawChatMessage
/* istanbul ignore next - tiny type guard with low testing value */
function isRawChatMessage(msg: MessageInput): msg is RawChatMessage {
  return "viewerId" in msg && "bitsAmount" in msg;
}

// bot 殘留在 DB 無 Channel 列的熱門聊天室時，sentinel
// 路徑每則訊息一行 WARN 會洗版。改節流（每分鐘一筆、附抑制數）；
// channelName 透過 error 參數帶出。一個實例一類，吵的頻道會壓掉其他
// 頻道的同類警告，屬可接受取捨。
const warnUnknownChannelSave = createThrottledWarn(
  "ViewerMessage",
  "略過訊息：找不到對應的頻道（saveMessage sentinel）"
);

export class ViewerMessageRepository {
  private shuttingDown = false;
  private saveInFlightCount = 0;
  private overflowDropCount = 0;
  private lastOverflowWarnAt = 0;
  private skippedUnauthorizedViewerCount = 0;
  private lastUnauthorizedViewerLogAt = 0;

  private readonly fingerprints = new FingerprintTracker();
  private readonly lookup: ViewerLookupBatcher;
  private readonly watchTimeQueue: WatchTimeRecalcQueue;
  private readonly buffer: MessageBuffer;

  // 推播/快取失效經注入 handler，repository 不直接推播；
  // 預設為真 notifier，singleton 與既有測試行為不變。
  constructor(
    private readonly onFlushCommitted: (
      result: FlushBatchResult
    ) => Promise<void> = notifyViewerStatsAfterFlush
  ) {
    this.lookup = new ViewerLookupBatcher({
      isShuttingDown: () => this.shuttingDown,
    });
    this.watchTimeQueue = new WatchTimeRecalcQueue({
      isShuttingDown: () => this.shuttingDown,
    });
    // 場次結束/重開路徑經註冊表喚醒補撈，不直接 import 本 facade
    // （watch-time-recalc-wakeup 檔頭）。singleton 建構即註冊。
    registerWatchTimeRecalcWakeup(() => this.resumePersistedWatchTimeTargets());
    this.buffer = new MessageBuffer({
      isShuttingDown: () => this.shuttingDown,
      flushBatch: (batch) => this.flushBatch(batch),
      onOverflowDrop: () => this.logOverflowDrop(),
    });
  }

  // commit 後副作用自帶 try/catch，失敗仍回 true 不重排（資料已落地）。
  private async runPostCommitEffects(result: FlushBatchResult): Promise<void> {
    try {
      this.watchTimeQueue.enqueueWatchTimeTargets(result.watchTimeTargets.values());
      await this.onFlushCommitted(result);
    } catch (sideEffectError) {
      logger.error(
        "ViewerMessage",
        "批次寫入 commit 後副作用失敗（資料已落地，不重排）",
        sideEffectError
      );
    }
  }

  resumePersistedWatchTimeTargets(): void {
    this.watchTimeQueue.resumePersistedWatchTimeTargets();
  }

  invalidateViewerLookupCache(twitchUserId: string): void {
    this.lookup.invalidateViewerLookupCache(twitchUserId);
  }

  private logOverflowDrop(): void {
    this.overflowDropCount += 1;
    const now = Date.now();

    if (now - this.lastOverflowWarnAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.warn(
        "ViewerMessage",
        `訊息緩衝區壓力過高：最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內丟棄了 ${this.overflowDropCount} 筆訊息（buffer ${this.buffer.messageBuffer.length}/${MESSAGE_BATCH_MAX_SIZE}）`
      );
      this.lastOverflowWarnAt = now;
      this.overflowDropCount = 0;
    }
  }

  private logSkippedUnauthorizedViewer(): void {
    this.skippedUnauthorizedViewerCount += 1;
    const now = Date.now();

    if (now - this.lastUnauthorizedViewerLogAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.debug(
        "ViewerMessage",
        `最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內略過了 ${this.skippedUnauthorizedViewerCount} 筆未授權或陌生 Viewer 的訊息`
      );
      this.lastUnauthorizedViewerLogAt = now;
      this.skippedUnauthorizedViewerCount = 0;
    }
  }

  /**
   * 保存訊息至資料庫（帶快取優化）
   * @param channelName Twitch 頻道名稱 (小寫)
   * @param message 解析後的訊息（可以是 ParsedMessage 或 RawChatMessage）
   */
  async saveMessage(channelName: string, messageInput: MessageInput): Promise<void> {
    // 統一轉換為 ParsedMessage
    /* istanbul ignore next - normalization branch is low-value and exercised indirectly */
    const message: ParsedMessage = isRawChatMessage(messageInput)
      ? MessageParser.fromRawMessage(messageInput)
      : messageInput;

    // 進行中計數涵蓋 lookup 到 enqueue，finally 遞減。
    this.saveInFlightCount += 1;
    try {
      // channel sentinel 檢查提前到 viewer lookup 之前，
      // 一定會被丟掉的訊息不先打 viewer 查詢。只提前 sentinel 判斷；
      // 正向 channelId 仍在 lookup 之後才讀，避免 await 期間頻道被刪
      // 改寫 sentinel 後訊息帶舊 id 進 buffer 撞 FK。
      if (cacheManager.get<string>(CacheKeys.channelLookup(channelName)) === CACHE_NULL_SENTINEL) {
        warnUnknownChannelSave(`channelName=${channelName}`);
        return;
      }

      // 1. 使用快取查找 Viewer（避免重複 DB 查詢）
      const lookup = await this.lookup.getCachedViewerId(message.twitchUserId);
      if (lookup.kind === "skip") {
        this.logSkippedUnauthorizedViewer();
        return;
      }
      const viewerId = lookup.kind === "found" ? lookup.viewerId : null;

      // 2. 優先只讀取 channel 快取，cache miss 留給 flush 時批次解析
      const cachedChannel = cacheManager.get<string>(CacheKeys.channelLookup(channelName));
      const channelId =
        cachedChannel === null
          ? null
          : cachedChannel === CACHE_NULL_SENTINEL
            ? CACHE_NULL_SENTINEL
            : cachedChannel;

      if (channelId === CACHE_NULL_SENTINEL) {
        warnUnknownChannelSave(`channelName=${channelName}`);
        return;
      }

      // 3. 批次寫入：將訊息加入緩衝，定期批次寫入 DB
      this.buffer.enqueueMessage({
        viewerId,
        twitchUserId: message.twitchUserId,
        displayName: message.displayName,
        channelId,
        channelName,
        // 不落地聊天原文/徽章/表情（無任何功能讀取，
        // 隱私政策只揭露訊息數量，PRD 設計為僅存彙總）。fingerprint
        // 仍用原文在記憶體計算去重，不受影響；buffer 只留空字串。
        messageText: "",
        messageType: message.messageType,
        timestamp: message.timestamp,
        bitsAmount: message.bits > 0 ? message.bits : null,
        emoteCount: message.emotes ? message.emotes.length : 0,
        retryCount: 0,
        fingerprint: buildMessageFingerprint(
          omitUndefined<Parameters<typeof buildMessageFingerprint>[0]>({
            viewerId,
            channelId,
            channelName,
            messageType: message.messageType,
            messageText: message.messageText,
            timestamp: message.timestamp,
            bitsAmount: message.bits > 0 ? message.bits : null,
            twitchMessageId: message.twitchMessageId,
          })
        ),
      });

      // 只入列不推播；stats-update 在 flush commit 後由
      // onFlushCommitted 發出。
    } catch (error) {
      logger.error("ViewerMessage", "儲存訊息失敗", error);
    } finally {
      this.saveInFlightCount -= 1;
    }
  }

  async flushPendingMessages(): Promise<void> {
    // messageBuffer 空了不代表沒事——retryBuffer 也可能有貨。
    if (this.buffer.messageBuffer.length === 0 && this.buffer.retryBuffer.length === 0) {
      return;
    }
    await this.buffer.flushBuffers();
  }

  /**
   * 關機排水：由 shutdown.ts 呼叫。先擋掉之後的排程 flush，
   * 等飛行中的 flush 跑完，把 retry buffer 一次性搬進來，再循環 flush 直到
   * 兩個 buffer 都空或超過期限；剩下的記數回傳給呼叫端寫 log 後丟棄。
   */
  async drainForShutdown(deadlineMs: number): Promise<{ dropped: number }> {
    this.shuttingDown = true;
    // 佇列中的 lookup 立即派送，不等 100ms 微批次窗口；
    // 之後進來的 saveMessage 也因 shuttingDown 直接派送。saveInFlightCount
    // 涵蓋 lookup 等待，drain 迴圈會等它們 enqueue（受期限約束）。
    this.lookup.dispatchViewerLookupBatches();
    if (this.buffer.flushTimer) {
      clearTimeout(this.buffer.flushTimer);
      this.buffer.flushTimer = null;
    }
    if (this.watchTimeQueue.watchTimeFlushTimer) {
      clearTimeout(this.watchTimeQueue.watchTimeFlushTimer);
      this.watchTimeQueue.watchTimeFlushTimer = null;
    }

    const deadline = Date.now() + Math.max(0, deadlineMs);
    this.buffer.forcePromoteRetryMessages();

    while (Date.now() < deadline) {
      if (this.buffer.flushPromise) {
        await this.buffer.flushPromise;
      }
      await this.buffer.flushBuffers();
      // buffer 空還不夠，saveMessage 進行中的訊息稍後才會
      // enqueue；兩者都歸零才結束（仍受 deadline 約束）。
      if (
        this.buffer.messageBuffer.length === 0 &&
        this.buffer.retryBuffer.length === 0 &&
        this.saveInFlightCount === 0
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // 關閉訊息入口後，期限內沒完成的 saveMessage 一律視為遺失
    // 計入 dropped（上界：其中可能有本來就會被 skip 的訊息）；之後真的到達
    // enqueueMessage 時只丟棄並記錄，不重複計數。
    this.buffer.messageDrainClosed = true;
    let dropped =
      this.buffer.messageBuffer.length + this.buffer.retryBuffer.length + this.saveInFlightCount;
    this.buffer.messageBuffer = [];
    this.buffer.retryBuffer = [];

    // 訊息 flush 會產生 watch-time targets，訊息 drain 後在期限內
    // 盡量排乾。target 已落 DB 待辦表，沒排完/失敗的留在表裡
    // 重啟補撈續跑，不再計入 dropped（正常部署不該因此 exit 1），
    // 只記延後筆數。
    while (
      Date.now() < deadline &&
      (this.watchTimeQueue.pendingWatchTimeTargets.size > 0 ||
        this.watchTimeQueue.watchTimeFlushPromise)
    ) {
      const remainingMs = deadline - Date.now();
      const flushPromise = this.watchTimeQueue.flushPendingWatchTimeTargets();
      const result = await Promise.race([
        flushPromise.then((failed) => ({ timedOut: false as const, failed })),
        new Promise<{ timedOut: true }>((resolve) =>
          setTimeout(() => resolve({ timedOut: true }), remainingMs)
        ),
      ]);
      if (!("failed" in result)) {
        break;
      }
    }
    const deferredWatchTimeTargets =
      this.watchTimeQueue.pendingWatchTimeTargets.size + this.watchTimeQueue.watchTimeInFlightCount;
    if (deferredWatchTimeTargets > 0) {
      logger.info(
        "ViewerMessage",
        `關機排水：${deferredWatchTimeTargets} 筆 watch-time 重算待辦延後至重啟後補撈`
      );
      this.watchTimeQueue.pendingWatchTimeTargets.clear();
    }

    return { dropped };
  }

  private async flushBatch(batch: BufferedMessage[]): Promise<boolean> {
    if (batch.length === 0) return true;

    // 整個 flushBatch 一個 try + 一條重排路徑：batch 已從 buffer
    // 移除後，寫入前的 resolve 失敗若不重排會直接丟失；catch 一律
    // 重排原始 batch（過濾掉的訊息下一輪再被過濾一次、重複的被
    // isRecentDuplicate 擋掉，結果無害）。
    try {
      const channelsResolvedBatch = await resolveChannelIds(batch);
      if (channelsResolvedBatch.length === 0) {
        return true;
      }

      const resolvedBatch = await resolveViewerIds(channelsResolvedBatch, () =>
        this.logSkippedUnauthorizedViewer()
      );
      if (resolvedBatch.length === 0) {
        return true;
      }

      const now = Date.now();
      const dedupedBatch = this.fingerprints.dedupeBatch(resolvedBatch, now);

      if (dedupedBatch.length === 0) {
        return true;
      }

      // INSERT + 三個聚合 upsert 在同一個 tx 裡，all-or-nothing。
      // tx 內的資格檢查用 FOR SHARE 鎖 viewer 列，與刪除 tx 第一條
      // UPDATE viewers 互斥：刪除先走，flush 等它提交後讀到 isAnonymized=true
      // 而跳過；flush 先走，刪除等到 flush 提交、再刪掉新列。ORDER BY id 只是
      // 保險（shared lock 彼此不互斥，真正互斥的只有刪除那一列的 UPDATE）。
      // timeout 取捨：FOR SHARE 可能要等一個正在跑的刪除 tx（刪重度使用者的
      // 全部訊息可能要好幾秒），給 15 秒；交易逾時（P2028）屬暫時性
      // 錯誤，整批重排只拉長退避、不計入重試上限，不因次數被丟棄
      //（仍可能因 retry buffer 滿或關機排水逾期而丟棄）。
      const result = await prisma.$transaction((tx) => persistBatch(tx, dedupedBatch), {
        maxWait: 6000,
        timeout: 15000,
      });

      // commit 之後才 mark fingerprint：維持舊行為，對 dedupedBatch 的全部訊息
      // mark（包含 ON CONFLICT 撞到的那些）；tx 失敗時不 mark，下一輪重排後
      // DB dedup 會再擋一次。
      for (const msg of dedupedBatch) {
        /* istanbul ignore next - fingerprint persistence is an internal dedup optimization */
        if (msg.fingerprint) {
          this.fingerprints.markFingerprintPersisted(msg.fingerprint, now);
        }
      }

      if (result === null) {
        return true;
      }

      await this.runPostCommitEffects(result);
      return true;
    } catch (error) {
      return this.requeueFailedBatch(batch, error);
    }
  }

  // 唯一重排路徑，重排原始 batch（暫時性錯誤
  // 只增 transientAttempts、不消耗丟棄上限）。
  private requeueFailedBatch(batch: BufferedMessage[], error: unknown): boolean {
    logger.error("ViewerMessage", "批次寫入訊息失敗", error);

    // all-or-nothing，失敗時什麼都沒落地，整批重排。
    // 重排原始 batch（不是 dedupedBatch）：resolve 階段就拋錯時 dedupedBatch
    // 還沒產生；被過濾掉的訊息下一輪再被過濾一次。
    // 死鎖等暫時性錯誤不消耗丟棄上限（retryCount 不遞增），
    // 但 transientAttempts 遞增拉長退避，避免 DB 長期故障時每 5 秒重打
    const transient = isTransientDbError(error);
    const retryableMessages = batch
      .map((message) =>
        omitUndefined<BufferedMessage>({
          ...message,
          retryCount: transient ? message.retryCount : message.retryCount + 1,
          transientAttempts: transient
            ? (message.transientAttempts ?? 0) + 1
            : message.transientAttempts,
        })
      )
      .filter((message) => message.retryCount <= MESSAGE_BATCH_MAX_RETRIES);

    const droppedMessages = batch.length - retryableMessages.length;

    if (retryableMessages.length > 0) {
      this.buffer.enqueueRetryMessages(retryableMessages);
    }

    if (droppedMessages > 0) {
      logger.error(
        "ViewerMessage",
        `${droppedMessages} 筆訊息在重試 ${MESSAGE_BATCH_MAX_RETRIES} 次後仍失敗，已放棄寫入`
      );
    }

    this.buffer.scheduleFlush();
    return false;
  }
}

export const viewerMessageRepository = new ViewerMessageRepository();
