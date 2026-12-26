/**
 * Heartbeat buffer、flush 排程/毒丸二分/重排、關機排水與同步入列
 * （拆分自 heartbeat-ingest.service，buffer 與 flush 狀態由本檔自持）。
 */

import { createHash } from "crypto";
import {
  CACHE_INVALIDATION_CONCURRENCY,
  mapBoundedParallelSettled,
} from "../../utils/bounded-parallel";
import { cacheManager } from "../../utils/cache-manager";
import { errorCodeOf, isDataError, isInfrastructureError } from "../../utils/db-errors";
import { logger } from "../../utils/logger";
import { omitUndefined } from "../../utils/omit-undefined";
import { runWithoutRequestContext } from "../../utils/request-context";
import {
  HEARTBEAT_BUFFER_MAX_SIZE,
  HEARTBEAT_FLUSH_BATCH_SIZE,
  HEARTBEAT_FLUSH_INTERVAL_MS,
  HEARTBEAT_FLUSH_POISON_BISECT_AFTER,
  HEARTBEAT_RETRY_WINDOW_MS,
} from "./heartbeat-ingest-config";
import {
  buildHeartbeatDedupKey,
  ensureHeartbeatDedupCleanupTimer,
  isDuplicateHeartbeat,
} from "./heartbeat-ingest-dedup";
import { flushEntries } from "./heartbeat-ingest.repository";
import {
  appendHeartbeatWal,
  initHeartbeatWal,
  resetHeartbeatWalForTesting,
  rewriteHeartbeatWal,
} from "./heartbeat-ingest-wal";
import type {
  HeartbeatIngestResult,
  HeartbeatSegment,
  PendingHeartbeat,
} from "./heartbeat-ingest.types";

const heartbeatBuffer = new Map<string, PendingHeartbeat>();
let heartbeatFlushTimer: NodeJS.Timeout | null = null;
let heartbeatFlushPromise: Promise<PendingHeartbeat[]> | null = null;
let heartbeatInFlightCount = 0;
let heartbeatAccepting = true;
let heartbeatFlushFailureCount = 0;

export function isAcceptingHeartbeats(): boolean {
  return heartbeatAccepting;
}

function scheduleHeartbeatFlush(immediate = false): void {
  if (!heartbeatAccepting) {
    return;
  }
  ensureHeartbeatDedupCleanupTimer();

  if (heartbeatFlushTimer) {
    if (!immediate || heartbeatFlushFailureCount > 0) {
      return;
    }
    clearTimeout(heartbeatFlushTimer);
    heartbeatFlushTimer = null;
  }

  const retryMultiplier = Math.min(1 << Math.min(heartbeatFlushFailureCount, 5), 32);
  const delayMs =
    immediate && heartbeatFlushFailureCount === 0
      ? 0
      : HEARTBEAT_FLUSH_INTERVAL_MS * retryMultiplier;

  heartbeatFlushTimer = setTimeout(
    /* istanbul ignore next - callback behavior is covered through higher-level heartbeat tests */
    () => {
      heartbeatFlushTimer = null;
      // 共用 timer 可能由某個請求排程，清掉繼承的
      // request context，flush 的 log 不掛錯請求。
      void runWithoutRequestContext(() => flushHeartbeatBuffer()).catch((err) => {
        /* istanbul ignore next - timer callback catch is difficult to observe deterministically */
        logger.warn("Extension", "flushHeartbeatBuffer failed in timer callback", err);
      });
    },
    delayMs
  );

  heartbeatFlushTimer.unref?.();
}

type FlushAttemptResult = {
  written: PendingHeartbeat[];
  /** 丟棄的項目，帶錯誤原因（log 才看得出為什麼丟）。 */
  dropped: Array<{ pending: PendingHeartbeat; errorCode?: string }>;
  /** 沒寫進去、要重排的項目（帶原本的 key）。 */
  failed: Array<[string, PendingHeartbeat]>;
};

/**
 * 二分隔離毒丸：整批 transaction 失敗時對半重試，遞迴到單筆。
 * 單筆只有在錯誤屬資料類時才認定是毒丸而丟棄；連線類一律重排，絕不在 DB
 * 斷線時丟資料。基礎設施錯誤（P1001 等連線類）提早中止：DB 斷線時再拆也
 * 寫不進去，直接把整段回傳為 failed。
 * 永不回傳 null（舊寫法兩半都失敗回 null，呼叫端整批重排或整批丟棄，
 * DB 抖動時會把整半當毒丸丟掉）。
 */
async function attemptFlushWithBisect(
  entries: Array<[string, PendingHeartbeat]>
): Promise<FlushAttemptResult> {
  try {
    const written = await flushEntries(entries);
    return { written, dropped: [], failed: [] };
  } catch (error) {
    if (isInfrastructureError(error)) {
      return { written: [], dropped: [], failed: entries };
    }
    if (entries.length === 1) {
      const entry = entries[0];
      if (!entry) return { written: [], dropped: [], failed: [] };
      const [key, pending] = entry;
      if (isDataError(error)) {
        return {
          written: [],
          dropped: [
            omitUndefined<{ pending: PendingHeartbeat; errorCode?: string }>({
              pending,
              errorCode: errorCodeOf(error),
            }),
          ],
          failed: [],
        };
      }
      return { written: [], dropped: [], failed: [[key, pending]] };
    }
    const mid = Math.ceil(entries.length / 2);
    const left = await attemptFlushWithBisect(entries.slice(0, mid));
    const right = await attemptFlushWithBisect(entries.slice(mid));
    return {
      written: [...left.written, ...right.written],
      dropped: [...left.dropped, ...right.dropped],
      failed: [...left.failed, ...right.failed],
    };
  }
}

/**
 * 把 flush 失敗的項目排回 buffer（5）。
 * Backstop：receivedAt 超過 24 小時（HEARTBEAT_RETRY_WINDOW_MS）的項目
 * 直接丟棄——server 本來就拒收這麼舊的 session。receivedAt 是 server
 * 收到請求的時間（不是區段時間），所以語意是「在 buffer 裡待超過 24h」；
 * 不要改用 heartbeatTimestamp / lastWatchedAt（23h59m 才收到的區段第一次
 * 失敗就會被丟掉）。起 lastWatchedAt 改為實際觀看結束時間，
 * backstop 改看 receivedAt。
 * DB 斷線超過 24h 時可能一次丟掉幾千筆，log 只記筆數與少量樣本 dedupKey 的
 * 截短 hash。
 * bisect 的 failed 與一般整批失敗都走這裡，backstop 兩邊都套用。
 */
/**
 *dedupKey = viewerId:channelId:timestamp:duration，是個人
 * 觀看明細，不能原文寫進 ERROR log。只留 sha256 前 12 碼，可用於比對同一筆
 * 是否重複出現，但無法還原觀眾/頻道。
 */
function hashDedupKeyForLog(dedupKey: string): string {
  return createHash("sha256").update(dedupKey).digest("hex").slice(0, 12);
}

/**：errorCode 分佈，例如 "P2003×3, unknown×1"。 */
function summarizeErrorCodes(codes: Array<string | undefined>): string {
  const counts = new Map<string, number>();
  for (const code of codes) {
    const key = code ?? "unknown";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts, ([code, count]) => `${code}×${count}`).join(", ");
}

function requeueHeartbeats(entries: Array<[string, PendingHeartbeat]>): void {
  const nowMs = Date.now();
  let droppedCount = 0;
  const droppedSamples: string[] = [];
  for (const [key, pending] of entries) {
    /* istanbul ignore next - defensive requeue guard during flush failure */
    if (heartbeatBuffer.has(key)) continue;
    if (nowMs - pending.receivedAt.getTime() > HEARTBEAT_RETRY_WINDOW_MS) {
      droppedCount += 1;
      if (droppedSamples.length < 5) droppedSamples.push(hashDedupKeyForLog(pending.dedupKey));
      continue;
    }
    heartbeatBuffer.set(key, pending);
  }
  if (droppedCount > 0) {
    logger.error(
      "EXTENSION",
      `Heartbeat flush 丟棄 ${droppedCount} 筆超過 24 小時的待重試資料（樣本 hash：${droppedSamples.join(", ")}${droppedCount > droppedSamples.length ? " 等" : ""}）`
    );
  }
  // 重排後可能暫時超出 buffer 上限（最多多一批），只告警，不裁剪。
  if (heartbeatBuffer.size > HEARTBEAT_BUFFER_MAX_SIZE) {
    logger.error(
      "EXTENSION",
      `Heartbeat buffer 超出上限（${heartbeatBuffer.size}/${HEARTBEAT_BUFFER_MAX_SIZE}），flush 持續失敗中`
    );
  }
}

async function flushHeartbeatBufferOnce(): Promise<PendingHeartbeat[]> {
  if (heartbeatBuffer.size === 0) {
    return [];
  }

  let cleanSuccess = false;
  let entries: Array<[string, PendingHeartbeat]> = [];
  try {
    entries = Array.from(heartbeatBuffer.entries()).slice(0, HEARTBEAT_FLUSH_BATCH_SIZE);
    heartbeatInFlightCount = entries.length;
    for (const [key] of entries) {
      heartbeatBuffer.delete(key);
    }

    const written = await flushEntries(entries);

    const affectedViewerIds = Array.from(new Set(written.map((heartbeat) => heartbeat.viewerId)));
    // 有限並行失效，避免逐一 await 拉長 flush、buffer 累積；
    // 任一失敗仍重拋進下方重排/二分路徑（抽共用 helper，語意不變）
    const invalidations = await mapBoundedParallelSettled(
      affectedViewerIds,
      CACHE_INVALIDATION_CONCURRENCY,
      (viewerId) => cacheManager.invalidateTag(`viewer:${viewerId}`)
    );
    const firstFailure = invalidations.find(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (firstFailure) {
      throw firstFailure.reason;
    }

    heartbeatFlushFailureCount = 0;
    cleanSuccess = true;
    return written;
  } catch (error) {
    heartbeatFlushFailureCount += 1;
    // 連續失敗達閾值時二分隔離毒丸；否則整批重排（dedup key 因 rollback 未被
    // 消耗，下次 flush 可重算，不遺失）。
    let written: PendingHeartbeat[] = [];
    let toRequeue: Array<[string, PendingHeartbeat]> = entries;
    if (heartbeatFlushFailureCount >= HEARTBEAT_FLUSH_POISON_BISECT_AFTER) {
      const result = await attemptFlushWithBisect(entries);
      written = result.written;
      toRequeue = result.failed;
      if (result.dropped.length > 0) {
        logger.error(
          "EXTENSION",
          // 只記筆數 + errorCode 分佈 + 截短 hash，不寫 dedupKey 原文。
          `Heartbeat flush 丟棄 ${result.dropped.length} 筆毒丸資料（errorCode：${summarizeErrorCodes(
            result.dropped.map(({ errorCode }) => errorCode)
          )}；樣本 hash：${result.dropped
            .slice(0, 5)
            .map(({ pending }) => hashDedupKeyForLog(pending.dedupKey))
            .join(", ")}${result.dropped.length > 5 ? " 等" : ""}）`
        );
      }
      if (written.length > 0) {
        const affectedViewerIds = Array.from(
          new Set(written.map((heartbeat) => heartbeat.viewerId))
        );
        for (const viewerId of affectedViewerIds) {
          await cacheManager.invalidateTag(`viewer:${viewerId}`);
        }
      }
      // 計數器同時控制 backoff（scheduleHeartbeatFlush 用
      // `1 << min(count, 5)` 決定重試間隔）。written > 0 或整批都有結果
      // （failed 為空）才重置；failed 不為空且 written 為空時不重置，保住
      // backoff——否則 DB 斷線期間 backoff 會從 32 倍掉回 1 倍，一直用基本
      // 間隔打掛掉的 DB。代價是每次失敗都再 bisect 一次，基礎設施錯誤的提早
      // 中止把這個代價壓到大約 1 個額外的 transaction。
      if (written.length > 0 || result.failed.length === 0) {
        heartbeatFlushFailureCount = 0;
      }
    }
    // 重排（bisect 的 failed 與一般整批失敗都走這裡，24h backstop 兩邊都套用）。
    requeueHeartbeats(toRequeue);
    if (toRequeue.length > 0) {
      logger.error("EXTENSION", "Flush heartbeat buffer failed", error);
    }
    return written;
  } finally {
    heartbeatInFlightCount = 0;
    // flush 結束以 buffer 快照重寫 WAL（written/dropped
    // 移除、requeue 與 flush 期間新入列保留）；同步區塊不與入列交錯。
    rewriteHeartbeatWal([...heartbeatBuffer.values()]);
    if (heartbeatAccepting && heartbeatBuffer.size > 0) {
      scheduleHeartbeatFlush(cleanSuccess);
    }
  }
}

/* exported for testing only */
export function flushHeartbeatBuffer(): Promise<PendingHeartbeat[]> {
  if (heartbeatFlushPromise) {
    return heartbeatFlushPromise;
  }
  const promise = flushHeartbeatBufferOnce().finally(() => {
    if (heartbeatFlushPromise === promise) {
      heartbeatFlushPromise = null;
    }
  });
  heartbeatFlushPromise = promise;
  return promise;
}

/**
 * 關機一開始就停止接受新心跳。handler 之後回 503，
 * extension 會把 session 放進 pending 重試，不會像回 200 後遺失。
 * 已在 handler 內 await channel lookup 的請求，會在寫入 buffer 前再檢查一次。
 */
export function stopAcceptingHeartbeats(): void {
  heartbeatAccepting = false;
  if (heartbeatFlushTimer) {
    clearTimeout(heartbeatFlushTimer);
    heartbeatFlushTimer = null;
  }
}

async function awaitWithDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    return { timedOut: true };
  }
  let timeoutId: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timeoutId = setTimeout(() => resolve({ timedOut: true }), remainingMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * 關機時排乾已回 200 的心跳 buffer。
 * 先等 timer 觸發的進行中 flush，再逐批 flush；DB 故障導致整批 requeue
 * 且 buffer 沒變小時立即停止，避免在關機期限內無限重試。
 */
export async function drainHeartbeatsForShutdown(deadlineMs: number): Promise<{ dropped: number }> {
  stopAcceptingHeartbeats();
  const deadlineAt = Date.now() + Math.max(0, deadlineMs);

  while (heartbeatBuffer.size > 0 || heartbeatFlushPromise) {
    if (Date.now() >= deadlineAt) {
      break;
    }
    const before = heartbeatBuffer.size + heartbeatInFlightCount;
    try {
      const result = await awaitWithDeadline(flushHeartbeatBuffer(), deadlineAt);
      if (result.timedOut) {
        break;
      }
    } catch (error) {
      logger.warn("EXTENSION", "Heartbeat drain flush failed", error);
      break;
    }
    const after = heartbeatBuffer.size + heartbeatInFlightCount;
    if (after === 0) {
      break;
    }
    if (after >= before) {
      break;
    }
  }

  return { dropped: heartbeatBuffer.size + heartbeatInFlightCount };
}

/**
 * 同步入 buffer 段：channel lookup await 期間可能開始關機，寫入前
 * 再檢查 accepting，且必須在 isDuplicateHeartbeat 之前，避免 503
 * 占用 dedup key。從這裡到 heartbeatBuffer.set 全是同步程式碼，
 * 不會被 drain 插隊（不可改成 async）。
 */
export function enqueueHeartbeat(
  viewerId: string,
  channelId: string,
  segment: HeartbeatSegment
): HeartbeatIngestResult {
  if (!heartbeatAccepting) {
    return { kind: "shutting-down" };
  }

  // Buffer 滿時回 503 背壓（extension 對 5xx 會重試進 pending，不遺失資料）。
  // 必須在 isDuplicateHeartbeat 之前：它檢查時就會把 key 寫進 cache，
  // 被 503 擋下的請求若已寫入 cache，重試時會拿到 deduped 而遺失資料。
  if (heartbeatBuffer.size >= HEARTBEAT_BUFFER_MAX_SIZE) {
    logger.error(
      "EXTENSION",
      `Heartbeat buffer 已滿（${heartbeatBuffer.size}/${HEARTBEAT_BUFFER_MAX_SIZE}），回 503 背壓`
    );
    return { kind: "buffer-full" };
  }

  // dedupKey 用客戶端送來、未裁剪的 (timestamp, duration) 計算，重試才會對到同一個 key。
  // timestamp 用正規化後的 toISOString（固定 24 字元），不用原始
  // 字串，dedupKey 長度才有上限。extension 本來就送 toISOString，正規化後與
  // 既有 DB 列的 key 相同，部署前後的重試仍對得上。
  const dedupKey = buildHeartbeatDedupKey(
    viewerId,
    channelId,
    segment.heartbeatTimestamp.toISOString(),
    segment.duration
  );
  if (isDuplicateHeartbeat(dedupKey)) {
    return { kind: "deduped" };
  }

  // 更新每日統計：date 取區段起點的 UTC 午夜（與訊息聚合、watch-time 一致；
  // 跨午夜的區段不拆分）。watchSeconds 是 A 裁剪後的秒數；重疊裁剪在 flush
  // 的 transaction 內用 DB 區間聯集做。
  const date = new Date(segment.startMs);
  date.setUTCHours(0, 0, 0, 0);

  const heartbeatKey = dedupKey;
  // lastWatchedAt 用實際觀看結束時間，不是伺服器時間
  const watchedUntil = new Date(segment.startMs + segment.countableDuration * 1000);
  const existing = heartbeatBuffer.get(heartbeatKey);
  if (existing) {
    // 同一 dedupKey = 同一 (timestamp, duration)。lastWatchedAt 不動：它要與
    // 已存的 watchSeconds 一致（首次若被未來裁剪，這次的 countableDuration
    // 可能較大，但 watchSeconds 不會跟著改）。receivedAt 照舊刷新（保留原本
    // 「重送會延長 backstop」的行為）。
    existing.receivedAt = new Date();
    return { kind: "deduped" };
  }
  const pending: PendingHeartbeat = {
    dedupKey,
    viewerId,
    channelId,
    // buffer 區段起點用校正後時間（dedupKey 用原始值）
    heartbeatTimestamp: new Date(segment.startMs),
    date,
    watchSeconds: segment.countableDuration,
    lastWatchedAt: watchedUntil,
    receivedAt: new Date(),
  };
  heartbeatBuffer.set(heartbeatKey, pending);

  // 回 200 前先 append WAL 落盤，強制終止後可復原；
  // 失敗只 log（保留記憶體 buffer，下次 flush 快照重寫補回）。
  appendHeartbeatWal(pending);

  scheduleHeartbeatFlush();

  // 心跳在 flush 的同意/偏好篩選之前，不得把 viewer+channel 寫進正式 log
  //（會繞過選擇退出）。降 debug 且只留數量監控。
  logger.debug(
    "EXTENSION",
    `Heartbeat buffered: duration=${segment.countableDuration}s, bufferSize=${heartbeatBuffer.size}`
  );

  return { kind: "accepted" };
}

/**
 * 啟用 WAL 並把上次強制終止遺留的心跳復原進 buffer。
 * server.ts 必須在 listen 前呼叫（復原晚於第一次 flush 快照重寫
 * 會蓋掉舊資料）；未呼叫時 WAL 停用，行為與舊版相同。
 */
export function initHeartbeatBufferWal(): void {
  const recovered = initHeartbeatWal();
  let restored = 0;
  for (const pending of recovered) {
    if (!heartbeatBuffer.has(pending.dedupKey)) {
      heartbeatBuffer.set(pending.dedupKey, pending);
      restored += 1;
    }
  }
  if (restored > 0) {
    logger.warn("EXTENSION", `Heartbeat WAL 復原 ${restored} 筆未寫入心跳，排入 flush`);
    scheduleHeartbeatFlush(true);
  }
}

/* istanbul ignore next -- test-only helper to reset module-level state between tests */
export function resetHeartbeatBuffer(): void {
  resetHeartbeatWalForTesting();
  if (heartbeatFlushTimer) {
    clearTimeout(heartbeatFlushTimer);
    heartbeatFlushTimer = null;
  }
  heartbeatBuffer.clear();
  heartbeatFlushPromise = null;
  heartbeatInFlightCount = 0;
  heartbeatAccepting = true;
  heartbeatFlushFailureCount = 0;
}
