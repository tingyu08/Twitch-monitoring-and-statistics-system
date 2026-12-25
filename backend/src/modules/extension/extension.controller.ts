/**
 * Extension Heartbeat Controller
 * 接收瀏覽器擴充功能發送的觀看心跳
 *
 * P0 Security: Now uses dedicated JWT authentication instead of raw viewerId
 */

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "crypto";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import { cacheManager } from "../../utils/cache-manager";
import { isDataError, isInfrastructureError, errorCodeOf } from "../../utils/db-errors";
import {
  EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
  signExtensionToken,
  verifyAccessToken,
} from "../../utils/jwt.utils";
import type { ExtensionAuthRequest } from "./extension.middleware";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";
import { DailyStatSource } from "../../types/db-values";

interface HeartbeatBody {
  channelName: string;
  timestamp: string;
  duration: number; // seconds
  sentAt?: string; // 送出當下的客戶端時間（時鐘校正）
}

export interface PendingHeartbeat {
  dedupKey: string;
  viewerId: string;
  channelId: string;
  heartbeatTimestamp: Date;
  date: Date;
  watchSeconds: number;
  // 實際觀看結束時間（區段起點 + 計入秒數），寫進 lifetime
  // lastWatchedAt。不能用伺服器收到時間：pending 重送 / buffer 延遲 flush 時
  // 會把幾小時前的觀看記成「剛剛」。
  lastWatchedAt: Date;
  // 伺服器收到請求的時間，只給 requeue backstop 判斷「在 buffer 裡待超過 24h」用。
  receivedAt: Date;
}

const CHANNEL_ID_CACHE_TTL_MS = 5 * 60 * 1000;
const CHANNEL_ID_CACHE_MAX_SIZE = Number(process.env.CHANNEL_ID_CACHE_MAX_SIZE || 5000);
const channelIdCache = new Map<string, { channelId: string; expiresAt: number }>();

/**
 * 快取容量管理：先清除過期項目，若仍超出上限則驅逐最舊的 10% 項目。
 * 利用 Map 的插入順序保證（最舊的 key 在最前面）。
 */
export function evictChannelIdCache(): void {
  const now = Date.now();
  // 第一輪：清除已過期項目（O(n) 但通常能釋放足夠空間）
  for (const [k, v] of channelIdCache) {
    if (v.expiresAt <= now) {
      channelIdCache.delete(k);
    }
  }
  // 第二輪：若仍超出上限，驅逐最舊的 10%
  /* istanbul ignore next - capacity guard depends on large runtime cache pressure */
  if (channelIdCache.size >= CHANNEL_ID_CACHE_MAX_SIZE) {
    const toRemove = Math.max(1, Math.floor(CHANNEL_ID_CACHE_MAX_SIZE * 0.1));
    let removed = 0;
    for (const k of channelIdCache.keys()) {
      if (removed >= toRemove) break;
      channelIdCache.delete(k);
      removed++;
    }
  }
}

const heartbeatDedupCache = new Map<string, number>();
const HEARTBEAT_FLUSH_INTERVAL_MS = Number(process.env.HEARTBEAT_FLUSH_INTERVAL_MS || 5000);
const HEARTBEAT_FLUSH_BATCH_SIZE = Number(process.env.HEARTBEAT_FLUSH_BATCH_SIZE || 200);
const HEARTBEAT_DEDUP_TTL_MS = Number(process.env.HEARTBEAT_DEDUP_TTL_MS || 5 * 60 * 1000);
const HEARTBEAT_DEDUP_MAX_CACHE_SIZE = Number(process.env.HEARTBEAT_DEDUP_MAX_CACHE_SIZE || 20000);
const HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS = Number(
  process.env.HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS || 60000
);
const heartbeatBuffer = new Map<string, PendingHeartbeat>();
let heartbeatFlushTimer: NodeJS.Timeout | null = null;
let isHeartbeatFlushing = false;
let heartbeatFlushPromise: Promise<PendingHeartbeat[]> | null = null;
let heartbeatInFlightCount = 0;
let heartbeatAccepting = true;
let heartbeatDedupCleanupTimer: NodeJS.Timeout | null = null;
let heartbeatFlushFailureCount = 0;

// 伺服器端心跳驗證常數
// - FUTURE_SLACK_MS：容許客戶端與伺服器時鐘誤差（duration 是心跳數推估，換頻道立即
//   提交可超前約 28 秒、雙分頁心跳加倍可超前 60 秒；超出的部分裁剪而非拒絕）。
// - RETRY_WINDOW_MS：區段起點最舊可接受時間。pending session 可能因 401/無 token
//   隔夜甚至隔數天才重試（等使用者回 dashboard 重新同步 token），24h 是折衷。
// - DAILY_VIEWER_CAP_SECONDS：每 viewer 每日觀看總量上限。區間聯集已把單頻道每日
//   總和 bound 在 86400 上下，真正的漏洞是跨頻道偽造（extension 只有單一
//   currentSession，合法輸出不會同時累積多個頻道），所以上限放在 viewer 維度。
// - BUFFER_MAX_SIZE：buffer 上限；滿時回 503 背壓（extension 對 5xx 會重試進
//   pending），絕不靜默丟棄已回 200 的資料。
const HEARTBEAT_FUTURE_SLACK_MS = 60 * 1000;
// 時鐘誤差校正門檻。|skew| 低於門檻不校正（skew 含網路
// 延遲，無條件校正會讓相鄰區段毫秒級錯位、時鐘正常者零行為變化才對）；
// 超過 24h 視同沒送（雙系統 RTC 解讀差 8 小時在可校正範圍內）。
const HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS = 10 * 1000;
const HEARTBEAT_SKEW_MAX_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_DAILY_VIEWER_CAP_SECONDS = Number(
  process.env.HEARTBEAT_DAILY_VIEWER_CAP_SECONDS || 90000
);
const HEARTBEAT_BUFFER_MAX_SIZE = Number(process.env.HEARTBEAT_BUFFER_MAX_SIZE || 5000);
// 連續失敗這麼多次後，二分拆批重試以隔離毒丸（見 attemptFlushWithBisect）。
const HEARTBEAT_FLUSH_POISON_BISECT_AFTER = 5;
// advisory lock 見 utils/viewer-write-lock（KT 起與訊息 flush、lifetime
// 完整重算共用同一把 per-viewer 鎖）。

interface TimeInterval {
  startMs: number;
  endMs: number;
}

/** 轉成 UTC 的 `YYYY-MM-DD HH:mm:ss` 字串，供 `::timestamp` 參數使用（不依賴 session TimeZone）。 */
function toUtcTimestampString(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** 合併已按 start 排序的區間，回傳聯集（每段 [start, end)）。 */
function mergeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const merged: TimeInterval[] = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, interval.endMs);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** 區段 [startMs, endMs) 與聯集的重疊秒數（無條件捨去到整秒）。 */
function overlapSecondsWithUnion(startMs: number, endMs: number, union: TimeInterval[]): number {
  let overlappedMs = 0;
  for (const interval of union) {
    if (interval.endMs <= startMs) continue;
    if (interval.startMs >= endMs) break;
    overlappedMs += Math.min(interval.endMs, endMs) - Math.max(interval.startMs, startMs);
  }
  return Math.floor(overlappedMs / 1000);
}

function buildHeartbeatKey(viewerId: string, channelId: string, date: Date): string {
  return `${viewerId}:${channelId}:${date.toISOString().slice(0, 10)}`;
}

function buildHeartbeatDedupKey(
  viewerId: string,
  channelId: string,
  timestamp: string,
  duration: number
): string {
  return `${viewerId}:${channelId}:${timestamp}:${duration}`;
}

function isDuplicateHeartbeat(dedupKey: string): boolean {
  const now = Date.now();

  const existing = heartbeatDedupCache.get(dedupKey);
  if (existing && existing > now) {
    return true;
  }

  /* istanbul ignore next - overflow guard depends on runtime cache pressure */
  if (heartbeatDedupCache.size >= HEARTBEAT_DEDUP_MAX_CACHE_SIZE) {
    cleanupExpiredHeartbeatDedupCache(now);
    if (heartbeatDedupCache.size >= HEARTBEAT_DEDUP_MAX_CACHE_SIZE) {
      const oldestKey = heartbeatDedupCache.keys().next().value;
      if (oldestKey) {
        heartbeatDedupCache.delete(oldestKey);
      }
    }
  }

  heartbeatDedupCache.set(dedupKey, now + HEARTBEAT_DEDUP_TTL_MS);
  return false;
}

function cleanupExpiredHeartbeatDedupCache(now: number = Date.now()): void {
  for (const [key, expiresAt] of heartbeatDedupCache) {
    if (expiresAt <= now) {
      heartbeatDedupCache.delete(key);
    }
  }
}

function ensureHeartbeatDedupCleanupTimer(): void {
  if (heartbeatDedupCleanupTimer) {
    return;
  }

  heartbeatDedupCleanupTimer = setInterval(() => {
    cleanupExpiredHeartbeatDedupCache();
  }, HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS);
  heartbeatDedupCleanupTimer.unref?.();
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
      void flushHeartbeatBuffer().catch((err) => {
        /* istanbul ignore next - timer callback catch is difficult to observe deterministically */
        logger.warn("Extension", "flushHeartbeatBuffer failed in timer callback", err);
      });
    },
    delayMs
  );

  heartbeatFlushTimer.unref?.();
}

/**
 * 單次 transaction 核心：dedup、區間聯集裁剪、每日上限、寫入統計
 * 全部在同一個 transaction 內完成。回傳實際寫入的 heartbeats（裁剪後秒數 > 0 者）。
 *
 * 流程：
 * 1. 依 viewerId 排序上 advisory lock，序列化同 viewer 的並行 flush（也讓每日
 *    上限的 SELECT 變準；LEAST 只是最後防線）。
 * 2. 查出本批 (viewer, channel) 在重疊範圍內的既有 dedup 區間。
 * 3. dedup INSERT（存 A 裁剪後的區間 `[start, start + watchSeconds)`；RETURNING
 *    決定 accepted）。失敗即整個 transaction 失敗，rollback 使 dedup key 未被
 *    消耗，下次 flush 可重算，不遺失。
 * 4. 區間聯集裁剪：可計秒數 = 區段長度 − 與既有聯集（含本批已接受區段）的重疊。
 *    亂序重試沒問題（periodic 提交先送新區段、再重送舊區段是正常路徑）。
 * 5. 每日上限（每 viewer 每日總量）：查出本批 viewer 在相關日期的全部 daily 列，
 *    依序裁剪；source='chat' 或 'message' 的列會被覆寫，額度要扣掉本批會碰到的
 *    所有這類列現值。
 * 6. 寫入 daily + lifetime（同一裁剪後秒數，保持一致）。
 */
async function flushEntries(
  entries: Array<[string, PendingHeartbeat]>
): Promise<PendingHeartbeat[]> {
  const initialPending = entries.map(([, pending]) => pending);
  if (initialPending.length === 0) return [];

  // 本批 A 裁剪後的區間範圍：[heartbeatTimestamp, +watchSeconds]
  // min/max 在資格過濾前計算（範圍較寬，查詢只是多撈一點，語意不變）。
  const segmentStarts = initialPending.map((p) => p.heartbeatTimestamp.getTime());
  const segmentEnds = initialPending.map(
    (p) => p.heartbeatTimestamp.getTime() + p.watchSeconds * 1000
  );
  const minStartMs = Math.min(...segmentStarts);
  const maxEndMs = Math.max(...segmentEnds);
  const viewerIds = Array.from(new Set(initialPending.map((p) => p.viewerId))).sort();

  // 明確 timeout 對齊其他寫入端（預設 5s 會被清除訊息
  // 的 FOR UPDATE 鎖等到逾時、整批重排）
  return prisma.$transaction(
    async (tx) => {
      const eligible = await filterEligibleHeartbeats(tx, initialPending, viewerIds);
      if (eligible.length === 0) return [];
      // 既有區間 SELECT 必須先於 dedup INSERT，否則會讀到本批自己的列
      const existingIntervals = await fetchExistingDedupIntervals(
        tx,
        eligible,
        minStartMs,
        maxEndMs
      );
      const acceptedKeys = await insertDedupRows(tx, eligible);
      const aggregated = aggregateCountableHeartbeats(eligible, acceptedKeys, existingIntervals);
      // aggregated 為空也要 return []（不是 throw）：dedup key 已寫入，
      // rollback 會讓它們被消耗掉又沒計入秒數。
      if (aggregated.length === 0) return [];
      const clamped = await clampToDailyCap(tx, aggregated);
      if (clamped.length === 0) return [];
      await writeDailyAndLifetime(tx, clamped);
      return clamped;
    },
    { maxWait: 6000, timeout: 15000 }
  );
}

export interface ExistingDedupInterval {
  viewerId: string;
  channelId: string;
  heartbeatTimestamp: Date;
  durationSeconds: number;
}

export interface DailyStatDelta {
  viewerId: string;
  channelId: string;
  date: Date;
  oldWatchSeconds: number;
  newWatchSeconds: number;
}

export interface LifetimeIncrement {
  viewerId: string;
  channelId: string;
  lastWatchedAt: Date;
  watchMinutes: number;
}

// flushEntries 階段 1：取 advisory lock + 資格過濾。必須是 tx 的第一個
// 呼叫（鎖序 advisory → viewers FOR SHARE，與刪除 tx 互斥）。
async function filterEligibleHeartbeats(
  tx: Prisma.TransactionClient,
  allPending: PendingHeartbeat[],
  viewerIds: string[]
): Promise<PendingHeartbeat[]> {
  // 1. advisory lock（共用函式內去重排序，防死鎖）
  await lockViewerWrites(tx, viewerIds);

  // 1b. flush 時過濾資格——正確性的依據（不是快取失效）。
  // 暫停/刪除/未同意的 viewer 在 handler 檢查與 flush 之間狀態可能改變，
  // buffer 裡也可能殘留舊心跳；只有在寫入前的這一查能保證不寫入。
  // 放在 lock 之後、dedup INSERT 之前：不合格者的 dedup key 不被消耗。
  // FOR SHARE 鎖 viewer 列，與刪除 tx 第一條
  // UPDATE viewers 互斥（advisory lock 保留：它還負責序列化同一 viewer
  // 的並行 flush，dedup 區間重疊計算依賴它）。
  // collectDailyWatchTime = false 的 viewer 不寫入。
  // 沒有同意記錄 = 全部同意（opt-out），所以用 NOT EXISTS；子查詢不影響
  // FOR SHARE 與刪除 tx 的互斥。
  const eligibleRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
  SELECT id FROM viewers
  WHERE id IN (${Prisma.join(viewerIds.map((id) => Prisma.sql`${id}::text`))})
    AND "collectionPaused" = false
    AND "isAnonymized" = false
    AND "consentedAt" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM viewer_privacy_consents c
      WHERE c."viewerId" = viewers.id AND c."collectDailyWatchTime" = false
    )
  ORDER BY id
  FOR SHARE
`);
  const eligibleViewerIds = new Set(eligibleRows.map((row) => row.id));
  const filteredCount = allPending.filter((p) => !eligibleViewerIds.has(p.viewerId)).length;
  if (filteredCount > 0) {
    logger.debug(
      "EXTENSION",
      `Heartbeat flush 過濾掉 ${filteredCount} 筆已暫停/已刪除/未同意 viewer 的心跳`
    );
  }
  return allPending.filter((p) => eligibleViewerIds.has(p.viewerId));
}

// flushEntries 階段 2：既有 dedup 區間查詢。
async function fetchExistingDedupIntervals(
  tx: Prisma.TransactionClient,
  allPending: PendingHeartbeat[],
  minStartMs: number,
  maxEndMs: number
): Promise<ExistingDedupInterval[]> {
  // 2. 既有 dedup 區間（兩邊都有界：下界多留 3600 秒，因 duration ≤ 3600）
  const pairKeys = Array.from(
    new Map(allPending.map((p) => [`${p.viewerId}:${p.channelId}`, p])).values()
  );
  return tx.$queryRaw<ExistingDedupInterval[]>(Prisma.sql`
  SELECT "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds"
  FROM extension_heartbeat_dedups
  WHERE ("viewerId", "channelId") IN (${Prisma.join(
    pairKeys.map((p) => Prisma.sql`(${p.viewerId}::text, ${p.channelId}::text)`)
  )})
    AND "heartbeatTimestamp" > ${toUtcTimestampString(new Date(minStartMs - 3600_000))}::timestamp
    AND "heartbeatTimestamp" < ${toUtcTimestampString(new Date(maxEndMs + 1000))}::timestamp
    AND "heartbeatTimestamp" + "durationSeconds" * interval '1 second' > ${toUtcTimestampString(
      new Date(minStartMs)
    )}::timestamp
`);
}

// flushEntries 階段 3：dedup INSERT，回傳被接受（非重複）的 dedupKey 集合。
async function insertDedupRows(
  tx: Prisma.TransactionClient,
  allPending: PendingHeartbeat[]
): Promise<Set<string>> {
  // 3. dedup INSERT（存 A 裁剪後的區間；注意 heartbeatTimestamp 用 ::timestamp
  //    配 UTC 字串，與第 2 步的查詢一致；舊資料是用 ::timestamptz 寫入，伺服器
  //    TZ 為 UTC 時兩者相同）
  const dedupInsertRows = allPending.map(
    (pending) =>
      Prisma.sql`(${randomUUID()}::text, ${pending.dedupKey}::text, ${pending.viewerId}::text, ${pending.channelId}::text, ${toUtcTimestampString(
        pending.heartbeatTimestamp
      )}::timestamp, ${pending.watchSeconds}::integer)`
  );
  const insertedRows = await tx.$queryRaw<Array<{ dedupKey: string }>>(Prisma.sql`
  INSERT INTO extension_heartbeat_dedups
    (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds")
  VALUES ${Prisma.join(dedupInsertRows)}
  ON CONFLICT("dedupKey") DO NOTHING
  RETURNING "dedupKey"
`);
  return new Set(insertedRows.map((row) => row.dedupKey));
}

// flushEntries 階段 4+5（純函式）：區間聯集裁剪 + 按 (viewer, channel, date)
// 聚合 + 排序。排序同時決定每日上限的扣除順序與 upsert 列順序（防死鎖），
// 不可省略。不 mutate 輸入：聚合只改 {...pending} 複本，失敗重排的原物件不受影響。
export function aggregateCountableHeartbeats(
  allPending: PendingHeartbeat[],
  acceptedKeys: Set<string>,
  existingIntervals: ExistingDedupInterval[]
): PendingHeartbeat[] {
  // 4. 區間聯集裁剪（只算與既有聯集不重疊的部分）
  const unionByKey = new Map<string, TimeInterval[]>();
  for (const row of existingIntervals) {
    const key = `${row.viewerId}:${row.channelId}`;
    const startMs = new Date(row.heartbeatTimestamp).getTime();
    const list = unionByKey.get(key) ?? [];
    list.push({ startMs, endMs: startMs + row.durationSeconds * 1000 });
    unionByKey.set(key, list);
  }
  for (const [key, list] of unionByKey) {
    list.sort((a, b) => a.startMs - b.startMs);
    unionByKey.set(key, mergeIntervals(list));
  }
  const countableByDedupKey = new Map<string, number>();
  const acceptedSorted = allPending
    .filter((p) => acceptedKeys.has(p.dedupKey))
    .sort((a, b) => a.heartbeatTimestamp.getTime() - b.heartbeatTimestamp.getTime());
  for (const pending of acceptedSorted) {
    const key = `${pending.viewerId}:${pending.channelId}`;
    const union = unionByKey.get(key) ?? [];
    const startMs = pending.heartbeatTimestamp.getTime();
    const endMs = startMs + pending.watchSeconds * 1000;
    const overlap = overlapSecondsWithUnion(startMs, endMs, union);
    countableByDedupKey.set(pending.dedupKey, Math.max(0, pending.watchSeconds - overlap));
    // 把本區段併入聯集，供本批後續區段使用
    union.push({ startMs, endMs });
    union.sort((a, b) => a.startMs - b.startMs);
    unionByKey.set(key, mergeIntervals(union));
  }

  // 5. 聚合（只取 countable > 0 者），按 (viewer, channel, date)
  const aggregatedByDay = new Map<string, PendingHeartbeat>();
  for (const pending of acceptedSorted) {
    const countable = countableByDedupKey.get(pending.dedupKey) ?? 0;
    if (countable <= 0) continue;
    const heartbeatKey = buildHeartbeatKey(pending.viewerId, pending.channelId, pending.date);
    const existing = aggregatedByDay.get(heartbeatKey);
    if (existing) {
      existing.watchSeconds += countable;
      /* istanbul ignore next - timestamp merge path is covered indirectly in aggregate tests */
      if (pending.lastWatchedAt > existing.lastWatchedAt) {
        existing.lastWatchedAt = pending.lastWatchedAt;
      }
    } else {
      aggregatedByDay.set(heartbeatKey, { ...pending, watchSeconds: countable });
    }
  }
  const aggregated = Array.from(aggregatedByDay.values());
  if (aggregated.length === 0) return [];
  aggregated.sort(
    (a, b) =>
      a.viewerId.localeCompare(b.viewerId) ||
      a.channelId.localeCompare(b.channelId) ||
      a.date.getTime() - b.date.getTime()
  );
  return aggregated;
}

// flushEntries 階段 6：每日上限裁剪。
async function clampToDailyCap(
  tx: Prisma.TransactionClient,
  aggregated: PendingHeartbeat[]
): Promise<PendingHeartbeat[]> {
  // 6. 每日上限（每 viewer 每日總量）：查出本批 viewer 在相關日期的全部 daily 列。
  //    source='chat' 或 'message' 的列會被覆寫，額度要扣掉本批會寫入的這類列現值總和；
  //    依序處理時，已被本批寫入的列視為 extension 列（用剩餘額度累扣）。
  //    注意：LEAST 只限制單列，擋不住 viewer 總量；SX 起聊天寫入路徑也拿
  //    同一把 advisory lock 序列化同 viewer 寫入，但 chat 估算本身不受此
  //    上限約束（之後重算仍可把當天推高），所以總量上限是近似精確、非絕對保證。
  const dailyViewerIds = Array.from(new Set(aggregated.map((p) => p.viewerId)));
  const dailyDates = Array.from(new Set(aggregated.map((p) => p.date.toISOString().slice(0, 10))));
  const existingDailyRows = await tx.$queryRaw<
    Array<{
      viewerId: string;
      channelId: string;
      date: Date;
      watchSeconds: number;
      source: string;
    }>
  >(Prisma.sql`
  SELECT "viewerId", "channelId", date, "watchSeconds", source
  FROM viewer_channel_daily_stats
  WHERE "viewerId" IN (${Prisma.join(dailyViewerIds.map((id) => Prisma.sql`${id}::text`))})
    AND date IN (${Prisma.join(dailyDates.map((d) => Prisma.sql`${d}::date`))})
`);
  const aggregatedKeys = new Set(
    aggregated.map((p) => `${p.viewerId}:${p.channelId}:${p.date.toISOString().slice(0, 10)}`)
  );
  const dayTotals = new Map<string, number>();
  const chatCreditByDay = new Map<string, number>();
  for (const row of existingDailyRows) {
    const dayKey = `${row.viewerId}:${new Date(row.date).toISOString().slice(0, 10)}`;
    dayTotals.set(dayKey, (dayTotals.get(dayKey) ?? 0) + row.watchSeconds);
    if (
      (row.source === DailyStatSource.CHAT || row.source === DailyStatSource.MESSAGE) &&
      aggregatedKeys.has(
        `${row.viewerId}:${row.channelId}:${new Date(row.date).toISOString().slice(0, 10)}`
      )
    ) {
      chatCreditByDay.set(dayKey, (chatCreditByDay.get(dayKey) ?? 0) + row.watchSeconds);
    }
  }
  const remainingByDay = new Map<string, number>();
  for (const [dayKey, total] of dayTotals) {
    remainingByDay.set(
      dayKey,
      HEARTBEAT_DAILY_VIEWER_CAP_SECONDS - (total - (chatCreditByDay.get(dayKey) ?? 0))
    );
  }
  const clamped: PendingHeartbeat[] = [];
  for (const pending of aggregated) {
    const dayKey = `${pending.viewerId}:${pending.date.toISOString().slice(0, 10)}`;
    const remaining = remainingByDay.get(dayKey) ?? HEARTBEAT_DAILY_VIEWER_CAP_SECONDS;
    const seconds = Math.min(pending.watchSeconds, Math.max(0, remaining));
    remainingByDay.set(dayKey, remaining - seconds);
    if (seconds > 0) {
      clamped.push({ ...pending, watchSeconds: seconds });
    }
  }
  return clamped;
}

// flushEntries 階段 7：寫入 daily + lifetime，順序固定不可並行。
async function writeDailyAndLifetime(
  tx: Prisma.TransactionClient,
  clamped: PendingHeartbeat[]
): Promise<void> {
  const dailyDeltas = await upsertDailyStats(tx, clamped);
  const { lifetimeIncrements, negativePairs } = buildLifetimeIncrements(clamped, dailyDeltas);
  await upsertLifetimeStats(tx, lifetimeIncrements);
  await reconcileNegativePairs(tx, negativePairs);
}

async function upsertDailyStats(
  tx: Prisma.TransactionClient,
  clamped: PendingHeartbeat[]
): Promise<DailyStatDelta[]> {
  // 7. 寫入 daily + lifetime（同一裁剪後秒數，保持一致）
  // 實測秒數取代估算值，不要疊加。'chat' 列（flush 建列時
  // watchSeconds=0）與 'message' 列（訊息推算的估算值）都直接被取代；
  // 已是 'extension' 的列才相加。反之 watch-time 也不覆寫 'extension' 列
  //（見 watch-time.service.ts 的 WHERE source <> 'extension'）。
  // 已知限制：同一天「早上聊天估算 + 晚上 extension 實測」時，早上的估算
  // 會被實測取代而遺失；要兩者兼得需分欄（estimatedSeconds /
  // measuredSeconds）加 migration，超出本階段範圍。
  const dailyRows = clamped.map(
    (pending) =>
      Prisma.sql`(${randomUUID()}::text, ${pending.viewerId}::text, ${pending.channelId}::text, ${pending.date}::date, ${
        pending.watchSeconds
      }::integer, ${"extension"}::text, ${new Date()}::timestamptz)`
  );
  const dailyKeys = clamped.map(
    (pending) =>
      Prisma.sql`(${pending.viewerId}::text, ${pending.channelId}::text, ${pending.date}::date)`
  );

  // lifetime 改加 daily 列的「變化量」，不是原始秒數。
  // 舊寫法在 daily 被取代時仍把完整秒數加進 lifetime，多算的部分永遠
  // 不自癒（nightly lifetime job 用 preventDecreases、不會往下修）。
  // old 與 up 在同一條語句、共用一個 snapshot，old 看到的是寫入前的值。
  return tx.$queryRaw<DailyStatDelta[]>(Prisma.sql`
  WITH old AS (
    SELECT "viewerId", "channelId", date, "watchSeconds"
    FROM viewer_channel_daily_stats
    WHERE ("viewerId", "channelId", date) IN (VALUES ${Prisma.join(dailyKeys)})
  ),
  up AS (
    INSERT INTO viewer_channel_daily_stats
      (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
    VALUES ${Prisma.join(dailyRows)}
    ON CONFLICT("viewerId", "channelId", date) DO UPDATE SET
      "watchSeconds" = LEAST(
        CASE
          WHEN viewer_channel_daily_stats.source IN ('chat', 'message')
            THEN excluded."watchSeconds"
          ELSE viewer_channel_daily_stats."watchSeconds" + excluded."watchSeconds"
        END,
        ${HEARTBEAT_DAILY_VIEWER_CAP_SECONDS}::integer
      ),
      source = 'extension',
      "updatedAt" = excluded."updatedAt"
    RETURNING "viewerId", "channelId", date, "watchSeconds"
  )
  SELECT up."viewerId" AS "viewerId", up."channelId" AS "channelId", up.date AS date,
    COALESCE(old."watchSeconds", 0) AS "oldWatchSeconds",
    up."watchSeconds" AS "newWatchSeconds"
  FROM up
  LEFT JOIN old
    ON old."viewerId" = up."viewerId"
    AND old."channelId" = up."channelId"
    AND old.date = up.date
`);
}

// 純函式：daily 變化量 → lifetime 分鐘增量（floor 差）+ 負變化量配對集合。
export function buildLifetimeIncrements(
  clamped: PendingHeartbeat[],
  dailyDeltas: DailyStatDelta[]
): { lifetimeIncrements: LifetimeIncrement[]; negativePairs: Set<string> } {
  const deltaByKey = new Map(
    dailyDeltas.map((row) => [
      `${row.viewerId}:${row.channelId}:${new Date(row.date).toISOString().slice(0, 10)}`,
      row,
    ])
  );
  // lifetime 分鐘增量用 floor 差，不要每批 ROUND(delta/60)。
  // 舊寫法每批四捨五入，30 秒一批會變 1 分鐘，頻繁短 flush 系統性灌水。
  // floor(new/60)-floor(old/60) 讓累計增量恰好等於 daily 總秒數的 floor，
  // 餘數留在 daily 列裡自然結轉。變化量可能為負（實測秒數小於被取代的
  // 估算值、或每日上限裁剪）：lifetime 不往下修，取 max(0, ...)。
  // 既有灌水部署後手動跑一次 runLifetimeStatsUpdate(true) 清掉。
  // 同一配對本批跨兩天時先按配對聚合，避免同一 INSERT ... ON CONFLICT
  // 出現重複 conflict key（PostgreSQL "cannot affect row a second time"）。
  const negativePairs = new Set<string>();
  const lifetimeByPair = new Map<string, LifetimeIncrement>();
  for (const pending of clamped) {
    const key = `${pending.viewerId}:${pending.channelId}:${pending.date.toISOString().slice(0, 10)}`;
    const delta = deltaByKey.get(key);
    const oldWatchSeconds = delta?.oldWatchSeconds ?? 0;
    const newWatchSeconds = delta?.newWatchSeconds ?? pending.watchSeconds;
    const rawDeltaMinutes = Math.floor(newWatchSeconds / 60) - Math.floor(oldWatchSeconds / 60);
    if (rawDeltaMinutes < 0) {
      negativePairs.add(`${pending.viewerId}:${pending.channelId}`);
    }
    const watchMinutes = Math.max(0, rawDeltaMinutes);
    const pairKey = `${pending.viewerId}:${pending.channelId}`;
    const existing = lifetimeByPair.get(pairKey);
    if (existing) {
      existing.watchMinutes += watchMinutes;
      if (pending.lastWatchedAt > existing.lastWatchedAt) {
        existing.lastWatchedAt = pending.lastWatchedAt;
      }
    } else {
      lifetimeByPair.set(pairKey, {
        viewerId: pending.viewerId,
        channelId: pending.channelId,
        lastWatchedAt: pending.lastWatchedAt,
        watchMinutes,
      });
    }
  }
  return { lifetimeIncrements: Array.from(lifetimeByPair.values()), negativePairs };
}

async function upsertLifetimeStats(
  tx: Prisma.TransactionClient,
  lifetimeIncrements: LifetimeIncrement[]
): Promise<void> {
  const lifetimeRows = lifetimeIncrements.map(
    (row) =>
      Prisma.sql`(${row.viewerId}::text, ${row.channelId}::text, ${row.lastWatchedAt}::timestamptz, ${row.watchMinutes}::integer)`
  );

  await tx.$executeRaw(Prisma.sql`
  WITH src ("viewerId", "channelId", "lastWatchedAt", "watchMinutes") AS (
    VALUES ${Prisma.join(lifetimeRows)}
  )
  INSERT INTO viewer_channel_lifetime_stats (
    id, "viewerId", "channelId", "lastWatchedAt", "totalWatchTimeMinutes",
    "totalSessions", "avgSessionMinutes", "firstWatchedAt",
    "totalMessages", "totalChatMessages", "totalSubscriptions", "totalCheers", "totalBits",
    "trackingStartedAt", "trackingDays", "longestStreakDays", "currentStreakDays",
    "activeDaysLast30", "activeDaysLast90", "mostActiveMonthCount",
    "createdAt", "updatedAt"
  )
  SELECT
    gen_random_uuid()::text AS id,
    src."viewerId",
    src."channelId",
    src."lastWatchedAt",
    src."watchMinutes",
    0, 0, src."lastWatchedAt",
    0, 0, 0, 0, 0,
    CURRENT_TIMESTAMP, 0, 0, 0,
    0, 0, 0,
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
  FROM src
  WHERE 1 = 1
  ON CONFLICT("viewerId", "channelId") DO UPDATE SET
    "lastWatchedAt" = CASE
      WHEN viewer_channel_lifetime_stats."lastWatchedAt" IS NULL
        OR excluded."lastWatchedAt" > viewer_channel_lifetime_stats."lastWatchedAt"
        THEN excluded."lastWatchedAt"
      ELSE viewer_channel_lifetime_stats."lastWatchedAt"
    END,
    -- 聊天 flush 先建列時 firstWatchedAt 為 NULL，
    -- 之後首次觀看 heartbeat 要補上，不必等每日 job。
    "firstWatchedAt" = COALESCE(
      viewer_channel_lifetime_stats."firstWatchedAt", excluded."firstWatchedAt"
    ),
    "totalWatchTimeMinutes" =
      viewer_channel_lifetime_stats."totalWatchTimeMinutes" + excluded."totalWatchTimeMinutes",
    "updatedAt" = CURRENT_TIMESTAMP
`);
}

async function reconcileNegativePairs(
  tx: Prisma.TransactionClient,
  negativePairs: Set<string>
): Promise<void> {
  // 負變化量（估算被實測取代）時以 daily 總和覆寫 lifetime，
  // 否則後續正增量會重複累加已計入的估算分鐘
  for (const pairKey of negativePairs) {
    const [viewerId, channelId] = pairKey.split(":");
    await tx.$executeRaw(Prisma.sql`
    UPDATE viewer_channel_lifetime_stats
    SET "totalWatchTimeMinutes" = COALESCE((
      SELECT FLOOR(SUM("watchSeconds") / 60)::integer
      FROM viewer_channel_daily_stats
      WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
    ), 0),
    "updatedAt" = CURRENT_TIMESTAMP
    WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
  `);
    // 摘要表同步下修，避免列表 GREATEST 選到舊高值
    await tx.$executeRaw(Prisma.sql`
    UPDATE viewer_channel_summary
    SET "totalWatchMin" = COALESCE((
      SELECT FLOOR(SUM("watchSeconds") / 60)::integer
      FROM viewer_channel_daily_stats
      WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
    ), 0)
    WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
  `);
  }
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
      const [key, pending] = entries[0];
      if (isDataError(error)) {
        return {
          written: [],
          dropped: [{ pending, errorCode: errorCodeOf(error) }],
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
 * 截短 hash（G1）。
 * bisect 的 failed 與一般整批失敗都走這裡，backstop 兩邊都套用。
 */
/**
 * G1：dedupKey = viewerId:channelId:timestamp:duration，是個人
 * 觀看明細，不能原文寫進 ERROR log。只留 sha256 前 12 碼，可用於比對同一筆
 * 是否重複出現，但無法還原觀眾/頻道。
 */
function hashDedupKeyForLog(dedupKey: string): string {
  return createHash("sha256").update(dedupKey).digest("hex").slice(0, 12);
}

/** G1：errorCode 分佈，例如 "P2003×3, unknown×1"。 */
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

  isHeartbeatFlushing = true;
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
    // 有限並行失效（每批 8），避免逐一 await 拉長 flush、buffer 累積
    for (let i = 0; i < affectedViewerIds.length; i += 8) {
      await Promise.all(
        affectedViewerIds
          .slice(i, i + 8)
          .map((viewerId) => cacheManager.invalidateTag(`viewer:${viewerId}`))
      );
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
          // G1：只記筆數 + errorCode 分佈 + 截短 hash，不寫 dedupKey 原文。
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
    isHeartbeatFlushing = false;
    heartbeatInFlightCount = 0;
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

async function getCachedChannelId(channelName: string): Promise<string | null> {
  const normalized = channelName.toLowerCase();
  const cached = channelIdCache.get(normalized);
  const now = Date.now();

  if (cached && cached.expiresAt > now) {
    return cached.channelId;
  }

  const channel = await prisma.channel.findFirst({
    where: {
      channelName: normalized,
    },
    orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // 同名舊頻道不可搶先
    select: {
      id: true,
    },
  });

  if (!channel) {
    channelIdCache.delete(normalized);
    return null;
  }

  // Evict expired or oldest entries if cache is at capacity
  /* istanbul ignore next - capacity path depends on runtime cache pressure */
  if (channelIdCache.size >= CHANNEL_ID_CACHE_MAX_SIZE) {
    evictChannelIdCache();
  }

  channelIdCache.set(normalized, {
    channelId: channel.id,
    expiresAt: now + CHANNEL_ID_CACHE_TTL_MS,
  });

  return channel.id;
}

/**
 * POST /api/extension/auth-token
 * Generate a dedicated extension JWT token for authenticated users
 * Requires: auth_token cookie (normal authentication)
 */
export async function getExtensionTokenHandler(req: Request, res: Response): Promise<void> {
  try {
    // Get auth token from cookie
    const authToken = req.cookies?.auth_token;
    if (!authToken) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }

    // Verify the access token
    const payload = verifyAccessToken(authToken);
    if (!payload || !payload.viewerId) {
      res.status(401).json({ error: "Invalid session" });
      return;
    }

    // Verify viewer exists and get tokenVersion
    const viewer = await getViewerAuthSnapshotById(payload.viewerId);

    if (!viewer) {
      res.status(401).json({ error: "Viewer not found" });
      return;
    }

    // 與 refresh 相同的嚴格比對：登出後 tokenVersion 已遞增，舊的 access token 不得再換發
    // extension token（未帶 tokenVersion 的 access token 也一併拒絕，fail closed）。
    if (payload.tokenVersion !== viewer.tokenVersion) {
      res.status(401).json({ error: "Token has been invalidated" });
      return;
    }

    // P1 Fix: Generate dedicated extension JWT with tokenVersion (7 天效期，註解）
    const extensionToken = signExtensionToken(payload.viewerId, viewer.tokenVersion);

    // 不在正式 log 記 viewerId（使用者行為明細），降 debug 只記事件。
    logger.debug("EXTENSION", "Generated extension token");

    // token 回應 no-store（比照 socket-token）
    res.setHeader("Cache-Control", "no-store");
    res.json({
      token: extensionToken,
      expiresIn: EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
    });
  } catch (error) {
    logger.error("EXTENSION", "Token generation error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}

/* istanbul ignore next -- test-only helper to reset module-level state between tests */
export function _resetHeartbeatStateForTesting(): void {
  if (heartbeatFlushTimer) {
    clearTimeout(heartbeatFlushTimer);
    heartbeatFlushTimer = null;
  }
  if (heartbeatDedupCleanupTimer) {
    clearInterval(heartbeatDedupCleanupTimer);
    heartbeatDedupCleanupTimer = null;
  }
  heartbeatBuffer.clear();
  heartbeatDedupCache.clear();
  channelIdCache.clear();
  isHeartbeatFlushing = false;
  heartbeatFlushPromise = null;
  heartbeatInFlightCount = 0;
  heartbeatAccepting = true;
  heartbeatFlushFailureCount = 0;
}

/**
 * POST /api/extension/heartbeat
 * 使用 ExtensionAuthRequest，viewerId 由 JWT 驗證而來，不信任 client 自報。
 */
export async function postHeartbeatHandler(
  req: ExtensionAuthRequest,
  res: Response
): Promise<void> {
  try {
    // P0 Security: viewerId is now extracted from JWT by middleware
    const viewerId = req.extensionUser?.viewerId;
    if (!viewerId) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }

    // 關機後回 503 讓 extension pending 重試，不要回 200
    // 把資料放進即將消失的記憶體 buffer。
    if (!heartbeatAccepting) {
      res.status(503).json({ error: "Server is shutting down, please retry later" });
      return;
    }

    // 已暫停收集的 viewer 不收心跳（middleware 已把
    // collectionPaused 掛在 extensionUser 上，不用再查一次）。回 200 忽略，
    // 不回 400，免得 extension 把它當錯誤反覆處理。
    if (req.extensionUser?.collectionPaused) {
      res.json({ success: true, ignored: "paused" });
      return;
    }

    const body = req.body as HeartbeatBody;
    const { channelName, duration, timestamp, sentAt } = body;

    if (!channelName || !duration || !timestamp) {
      res.status(400).json({ error: "Missing channelName, timestamp or duration" });
      return;
    }

    const heartbeatTimestamp = new Date(timestamp);
    if (Number.isNaN(heartbeatTimestamp.getTime())) {
      res.status(400).json({ error: "Invalid timestamp format" });
      return;
    }

    // duration 防禦檢查（schema 已有 max(3600)，直接呼叫 handler 時再擋一次）
    if (!Number.isInteger(duration) || duration <= 0 || duration > 3600) {
      res.status(400).json({ error: "Invalid duration" });
      return;
    }

    // 伺服器端區間驗證（務必在 isDuplicateHeartbeat 之前，
    // 否則被拒絕的請求也會寫進 dedup cache）。
    // timestamp 是區段起點、duration 是心跳數推估的秒數（非實際經過時間）：
    // 換頻道立即提交可超前約 28 秒、雙分頁心跳加倍可超前 60 秒，所以未來的
    // 部分用裁剪而非拒絕；只有起點就超前太多時才認定偽造或時鐘壞掉而拒絕。
    const nowMs = Date.now();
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
          // 只記 skew 量級，不帶 viewer/channel（CI 去識別原則）
          logger.debug("EXTENSION", `Heartbeat 時鐘校正：skew=${Math.round(skewMs / 1000)}s`);
        }
      }
    }
    if (startMs > nowMs + HEARTBEAT_FUTURE_SLACK_MS) {
      res.status(400).json({ error: "Timestamp is too far in the future" });
      return;
    }
    if (startMs < nowMs - HEARTBEAT_RETRY_WINDOW_MS) {
      // 超過 24h 的區段（pending session 早該重試完）：回 200 忽略，不回 400，
      // 免得 extension 把它當錯誤反覆處理。
      res.json({ success: true, ignored: "stale" });
      return;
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
      res.json({ success: true, deduped: true });
      return;
    }

    // 查找頻道
    const channelId = await getCachedChannelId(channelName);

    if (!channelId) {
      logger.debug("EXTENSION", `Channel not found: ${channelName}`);
      res.json({ success: true, message: "Channel not tracked" });
      return;
    }

    // channel lookup await 期間可能開始關機；寫入 buffer
    // 前再檢查一次，且必須在 isDuplicateHeartbeat 之前，避免 503 占用 dedup key。
    // 從這裡到 heartbeatBuffer.set 全是同步程式碼，不會再被 drain 插隊。
    if (!heartbeatAccepting) {
      res.status(503).json({ error: "Server is shutting down, please retry later" });
      return;
    }

    // Buffer 滿時回 503 背壓（extension 對 5xx 會重試進 pending，不遺失資料）。
    // 必須在 isDuplicateHeartbeat 之前：它檢查時就會把 key 寫進 cache，
    // 被 503 擋下的請求若已寫入 cache，重試時會拿到 deduped 而遺失資料。
    if (heartbeatBuffer.size >= HEARTBEAT_BUFFER_MAX_SIZE) {
      logger.error(
        "EXTENSION",
        `Heartbeat buffer 已滿（${heartbeatBuffer.size}/${HEARTBEAT_BUFFER_MAX_SIZE}），回 503 背壓`
      );
      res.status(503).json({ error: "Heartbeat buffer is full, please retry later" });
      return;
    }

    // dedupKey 用客戶端送來、未裁剪的 (timestamp, duration) 計算，重試才會對到同一個 key。
    // timestamp 用正規化後的 toISOString（固定 24 字元），不用原始
    // 字串，dedupKey 長度才有上限。extension 本來就送 toISOString，正規化後與
    // 既有 DB 列的 key 相同，部署前後的重試仍對得上。
    const dedupKey = buildHeartbeatDedupKey(
      viewerId,
      channelId,
      heartbeatTimestamp.toISOString(),
      duration
    );
    if (isDuplicateHeartbeat(dedupKey)) {
      res.json({ success: true, deduped: true });
      return;
    }

    // 更新每日統計：date 取區段起點的 UTC 午夜（與訊息聚合、watch-time 一致；
    // 跨午夜的區段不拆分）。watchSeconds 是 A 裁剪後的秒數；重疊裁剪在 flush
    // 的 transaction 內用 DB 區間聯集做。
    const date = new Date(startMs);
    date.setUTCHours(0, 0, 0, 0);

    const heartbeatKey = dedupKey;
    // lastWatchedAt 用實際觀看結束時間，不是伺服器時間
    const watchedUntil = new Date(startMs + countableDuration * 1000);
    const existing = heartbeatBuffer.get(heartbeatKey);
    if (existing) {
      // 同一 dedupKey = 同一 (timestamp, duration)。lastWatchedAt 不動：它要與
      // 已存的 watchSeconds 一致（首次若被未來裁剪，這次的 countableDuration
      // 可能較大，但 watchSeconds 不會跟著改）。receivedAt 照舊刷新（保留原本
      // 「重送會延長 backstop」的行為）。
      existing.receivedAt = new Date();
      res.json({ success: true, deduped: true });
      return;
    } else {
      heartbeatBuffer.set(heartbeatKey, {
        dedupKey,
        viewerId,
        channelId,
        // buffer 區段起點用校正後時間（dedupKey 用原始值）
        heartbeatTimestamp: new Date(startMs),
        date,
        watchSeconds: countableDuration,
        lastWatchedAt: watchedUntil,
        receivedAt: new Date(),
      });
    }

    scheduleHeartbeatFlush();

    // 心跳在 flush 的同意/偏好篩選之前，不得把 viewer+channel 寫進正式 log
    //（會繞過選擇退出）。降 debug 且只留數量監控。
    logger.debug(
      "EXTENSION",
      `Heartbeat buffered: duration=${countableDuration}s, bufferSize=${heartbeatBuffer.size}`
    );

    res.json({ success: true });
  } catch (error) {
    logger.error("EXTENSION", "Heartbeat error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
