/**
 * Heartbeat flush transaction 與統計 SQL 寫入
 * （拆分自 heartbeat-ingest.service）。
 * dedup、每日上限、daily/lifetime 寫入全部在此；時數計算與
 * 覆蓋語意逐字搬移、未做任何調整（合併規則待拍板）。
 */

import {
  Prisma,
  type ExtensionHeartbeatDedup,
  type Viewer,
  type ViewerChannelDailyStat,
} from "@prisma/client";
import { randomUUID } from "crypto";
import { prisma } from "../../db/prisma";
import { DailyStatSource, MAX_HEARTBEAT_DURATION_SECONDS } from "../../types/db-values";
import { logger } from "../../utils/logger";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import {
  aggregateCountableHeartbeats,
  buildLifetimeIncrements,
} from "./heartbeat-ingest-aggregation";
import { HEARTBEAT_DAILY_VIEWER_CAP_SECONDS } from "./heartbeat-ingest-config";
import type {
  DailyStatDelta,
  ExistingDedupInterval,
  LifetimeIncrement,
  PendingHeartbeat,
} from "./heartbeat-ingest.types";

/** 轉成 UTC 的 `YYYY-MM-DD HH:mm:ss` 字串，供 `::timestamp` 參數使用（不依賴 session TimeZone）。 */
function toUtcTimestampString(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** 合併已按 start 排序的區間，回傳聯集（每段 [start, end)）。 */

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
export async function flushEntries(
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
  const eligibleRows = await tx.$queryRaw<Array<Pick<Viewer, "id">>>(Prisma.sql`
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
  // 2. 既有 dedup 區間（兩邊都有界：下界多留一個上限秒數，因 duration 不超過上限）
  const pairKeys = Array.from(
    new Map(allPending.map((p) => [`${p.viewerId}:${p.channelId}`, p])).values()
  );
  return tx.$queryRaw<ExistingDedupInterval[]>(Prisma.sql`
  SELECT "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds"
  FROM extension_heartbeat_dedups
  WHERE ("viewerId", "channelId") IN (${Prisma.join(
    pairKeys.map((p) => Prisma.sql`(${p.viewerId}::text, ${p.channelId}::text)`)
  )})
    AND "heartbeatTimestamp" > ${toUtcTimestampString(new Date(minStartMs - MAX_HEARTBEAT_DURATION_SECONDS * 1000))}::timestamp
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
  const insertedRows = await tx.$queryRaw<
    Array<Pick<ExtensionHeartbeatDedup, "dedupKey">>
  >(Prisma.sql`
  INSERT INTO extension_heartbeat_dedups
    (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds")
  VALUES ${Prisma.join(dedupInsertRows)}
  ON CONFLICT("dedupKey") DO NOTHING
  RETURNING "dedupKey"
`);
  return new Set(insertedRows.map((row) => row.dedupKey));
}

// flushEntries 階段 6：每日上限裁剪。
async function clampToDailyCap(
  tx: Prisma.TransactionClient,
  aggregated: PendingHeartbeat[]
): Promise<PendingHeartbeat[]> {
  // 6. 每日上限（每 viewer 每日總量）：查出本批 viewer 在相關日期的全部 daily 列。
  //    source='chat' 或 'message' 的列會被覆寫，額度要扣掉本批會寫入的這類列現值總和；
  //    依序處理時，已被本批寫入的列視為 extension 列（用剩餘額度累扣）。
  //    注意：LEAST 只限制單列，擋不住 viewer 總量；聊天寫入路徑也拿
  //    同一把 advisory lock 序列化同 viewer 寫入，但 chat 估算本身不受此
  //    上限約束（之後重算仍可把當天推高），所以總量上限是近似精確、非絕對保證。
  const dailyViewerIds = Array.from(new Set(aggregated.map((p) => p.viewerId)));
  const dailyDates = Array.from(new Set(aggregated.map((p) => p.date.toISOString().slice(0, 10))));
  const existingDailyRows = await tx.$queryRaw<
    Array<
      Pick<ViewerChannelDailyStat, "viewerId" | "channelId" | "date" | "watchSeconds" | "source">
    >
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
