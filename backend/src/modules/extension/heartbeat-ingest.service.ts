/**
 * Heartbeat Ingest Service
 * 瀏覽器擴充功能觀看心跳的領域邏輯：驗證/時鐘校正/裁剪、dedup、
 * buffer 背壓、批次 flush 交易、關機排水。HTTP 映射留在
 * extension.controller；server.ts 關機排水直接 import 本檔，
 * 不再經 controller。
 *
 * Security: viewerId 由 JWT 驗證而來（middleware），不信任 client 自報。
 *
 * 拆分：本檔保留入站編排（resolve/ingest/reset）並 re-export
 * 公開 API，實作依職責分至 heartbeat-ingest.types（型別）、
 * -config（常數）、-aggregation（區間聯集/純聚合）、
 * -channel.service（channelId 快取）、-dedup（記憶體 dedup）、
 * -repository（flush transaction/統計 SQL）、-buffer
 * （buffer/flush 排程/排水/入列）。公開 API 與行為不變。
 */

import { MAX_HEARTBEAT_DURATION_SECONDS } from "../../types/db-values";
import { logger } from "../../utils/logger";
import { getRecordField, getStringField } from "../../utils/request-values";
import {
  enqueueHeartbeat,
  isAcceptingHeartbeats,
  resetHeartbeatBuffer,
} from "./heartbeat-ingest-buffer";
import { getCachedChannelId, resetChannelIdCache } from "./heartbeat-ingest-channel.service";
import {
  HEARTBEAT_FUTURE_SLACK_MS,
  HEARTBEAT_RETRY_WINDOW_MS,
  HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS,
  HEARTBEAT_SKEW_MAX_MS,
} from "./heartbeat-ingest-config";
import { resetHeartbeatDedup } from "./heartbeat-ingest-dedup";
import type { HeartbeatIngestResult, HeartbeatSegment } from "./heartbeat-ingest.types";

export {
  aggregateCountableHeartbeats,
  buildLifetimeIncrements,
} from "./heartbeat-ingest-aggregation";
export {
  drainHeartbeatsForShutdown,
  flushHeartbeatBuffer,
  initHeartbeatBufferWal,
  stopAcceptingHeartbeats,
} from "./heartbeat-ingest-buffer";
export { evictChannelIdCache } from "./heartbeat-ingest-channel.service";
export type {
  DailyStatDelta,
  ExistingDedupInterval,
  HeartbeatBody,
  HeartbeatIngestResult,
  LifetimeIncrement,
  PendingHeartbeat,
} from "./heartbeat-ingest.types";

/* istanbul ignore next -- test-only helper to reset module-level state between tests */
export function _resetHeartbeatStateForTesting(): void {
  resetHeartbeatBuffer();
  resetHeartbeatDedup();
  resetChannelIdCache();
}

/**
 * 純驗證/校正段（不碰 buffer 與 DB）：欄位、時間戳、duration、
 * sentAt 時鐘校正、未來/過舊裁剪。
 * payload 以 unknown 收下逐欄窄化（req.body 是 any，不再
 * as HeartbeatBody 蒙混）；缺欄位/型別錯回 invalid 400，body 為
 * undefined 亦同（舊寫法解構 throw 回 500，改 400 是刻意修正）。
 */
function resolveHeartbeatSegment(
  payload: unknown,
  nowMs: number
):
  | HeartbeatSegment
  | { kind: "invalid"; message: string }
  | { kind: "stale" }
  | { kind: "deduped" } {
  const channelName = getStringField(payload, "channelName");
  const timestamp = getStringField(payload, "timestamp");
  const sentAt = getStringField(payload, "sentAt");
  const rawDuration: unknown = getRecordField(payload, "duration");
  const duration = typeof rawDuration === "number" ? rawDuration : undefined;

  if (!channelName || !duration || !timestamp) {
    return { kind: "invalid", message: "Missing channelName, timestamp or duration" };
  }

  const heartbeatTimestamp = new Date(timestamp);
  if (Number.isNaN(heartbeatTimestamp.getTime())) {
    return { kind: "invalid", message: "Invalid timestamp format" };
  }

  // duration 防禦檢查（schema 已有上限，直接呼叫 handler 時再擋一次）
  if (!Number.isInteger(duration) || duration <= 0 || duration > MAX_HEARTBEAT_DURATION_SECONDS) {
    return { kind: "invalid", message: "Invalid duration" };
  }

  // 伺服器端區間驗證（務必在 isDuplicateHeartbeat 之前，
  // 否則被拒絕的請求也會寫進 dedup cache）。
  // timestamp 是區段起點、duration 是心跳數推估的秒數（非實際經過時間）：
  // 換頻道立即提交可超前約 28 秒、雙分頁心跳加倍可超前 60 秒，所以未來的
  // 部分用裁剪而非拒絕；只有起點就超前太多時才認定偽造或時鐘壞掉而拒絕。
  const rawStartMs = heartbeatTimestamp.getTime();
  // 以 sentAt 估算客戶端時鐘誤差並校正區段起點。
  // dedupKey 仍用原始 timestamp（重試 sentAt 不同但 key 相同）。
  let startMs = rawStartMs;
  if (sentAt) {
    const sentAtMs = new Date(sentAt).getTime();
    if (!Number.isNaN(sentAtMs)) {
      const skewMs = nowMs - sentAtMs;
      if (
        Math.abs(skewMs) > HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS &&
        Math.abs(skewMs) <= HEARTBEAT_SKEW_MAX_MS
      ) {
        startMs = rawStartMs + skewMs;
        // 只記 skew 量級，不帶 viewer/channel（log 去識別原則）
        logger.debug("EXTENSION", `Heartbeat 時鐘校正：skew=${Math.round(skewMs / 1000)}s`);
      }
    }
  }
  if (startMs > nowMs + HEARTBEAT_FUTURE_SLACK_MS) {
    return { kind: "invalid", message: "Timestamp is too far in the future" };
  }
  if (startMs < nowMs - HEARTBEAT_RETRY_WINDOW_MS) {
    // 超過重試視窗（24h）的區段回 200 忽略，狀態碼語意見
    // types/heartbeat-contract.ts；extension 的 pending 也在同一視窗淘汰。
    return { kind: "stale" };
  }
  const countableDuration = Math.min(
    duration,
    Math.floor((nowMs + HEARTBEAT_FUTURE_SLACK_MS - startMs) / 1000)
  );
  if (countableDuration < duration) {
    // 此處尚未經同意/偏好篩選，不記 viewer/channel 明細。
    logger.warn(
      "EXTENSION",
      `Heartbeat duration 已裁剪：請求 ${duration}s，僅計入 ${countableDuration}s`
    );
  }
  if (countableDuration <= 0) {
    return { kind: "deduped" };
  }
  return { kind: "segment", channelName, heartbeatTimestamp, duration, startMs, countableDuration };
}

/**
 * 心跳入站編排。順序與原 handler 逐字一致：accepting 檢查在 paused
 * 前、驗證在 paused 後、channel lookup 前不新增 await（findFirst
 * 同步呼叫）、lookup 後同步 enqueue。不 catch：錯誤往上丟，
 * controller 維持原本 log 與 500。
 */
export async function ingestHeartbeat(
  viewerId: string,
  collectionPaused: boolean | undefined,
  payload: unknown
): Promise<HeartbeatIngestResult> {
  // 關機後回 503 讓 extension pending 重試，不要回 200
  // 把資料放進即將消失的記憶體 buffer。
  if (!isAcceptingHeartbeats()) {
    return { kind: "shutting-down" };
  }

  // 已暫停收集、沒有有效同意或關閉每日觀看時數的 viewer 不收心跳
  //（middleware 已算進 extensionUser.collectionPaused，不用再查）。
  // 回 200 忽略，狀態碼語意見 types/heartbeat-contract.ts。
  if (collectionPaused) {
    return { kind: "paused" };
  }

  const segment = resolveHeartbeatSegment(payload, Date.now());
  if (segment.kind !== "segment") {
    return segment;
  }

  const channelId = await getCachedChannelId(segment.channelName);
  if (!channelId) {
    logger.debug("EXTENSION", `Channel not found: ${segment.channelName}`);
    return { kind: "channel-not-tracked" };
  }

  return enqueueHeartbeat(viewerId, channelId, segment);
}
