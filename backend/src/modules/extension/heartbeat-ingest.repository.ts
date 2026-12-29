/**
 * Heartbeat flush transaction 與統計 SQL 寫入
 * （拆分自 heartbeat-ingest.service）。
 * dedup、每日上限、daily/lifetime 寫入全部在此。daily 拆
 * measured（實測）/estimated（聊天推算）兩欄，有效值取較大，
 * 實測累積不蓋掉推算（方案見 docs/technical/watch-time-single-source.md）。
 */

import {
  Prisma,
  type ExtensionHeartbeatDedup,
  type Viewer,
  type ViewerPrivacyConsent,
  type ViewerChannelDailyStat,
} from "@prisma/client";
import { randomUUID } from "crypto";
import { prisma } from "../../db/prisma";
import { consentVersionThreshold } from "../../services/privacy-consent.service";
import { MAX_HEARTBEAT_DURATION_SECONDS } from "../../types/db-values";
import { logger } from "../../utils/logger";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import {
  aggregateCountableHeartbeats,
  buildLifetimeIncrements,
} from "./heartbeat-ingest-aggregation";
import {
  HEARTBEAT_DAILY_VIEWER_CAP_SECONDS,
  HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS,
} from "./heartbeat-ingest-config";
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

/**
 * 單次 transaction 核心：dedup、區間聯集裁剪、每日上限、寫入統計
 * 全部在同一個 transaction 內完成。回傳實際寫入的 heartbeats（裁剪後秒數 > 0 者）。
 *
 * 流程：
 * 1. 依 viewerId 排序上 advisory lock，序列化同 viewer 的並行 flush（也讓每日
 *    上限的 SELECT 變準；LEAST 只是最後防線）。
 * 2. 查出本批 (viewer, channel) 在重疊範圍內的既有 dedup 區間。
 * 3. dedup INSERT（存未來裁剪後的區間 `[start, start + watchSeconds)`；RETURNING
 *    決定 accepted）。失敗即整個 transaction 失敗，rollback 使 dedup key 未被
 *    消耗，下次 flush 可重算，不遺失。
 * 4. 區間聯集裁剪：可計秒數 = 區段長度 − 與既有聯集（含本批已接受區段）的重疊。
 *    亂序重試沒問題（periodic 提交先送新區段、再重送舊區段是正常路徑）。
 * 5. 每日上限（每 viewer 每日實測總量）：查出本批 viewer 在相關日期的全部
 *    daily 列 measured 總和，依序裁剪；推算不佔實測額度。
 * 6. 寫入 daily + lifetime（同一裁剪後秒數，保持一致）。
 */
export async function flushEntries(
  entries: Array<[string, PendingHeartbeat]>
): Promise<PendingHeartbeat[]> {
  const initialPending = entries.map(([, pending]) => pending);
  if (initialPending.length === 0) return [];

  // 本批未來裁剪後的區間範圍：[heartbeatTimestamp, +watchSeconds]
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
      // aggregated 為空也要 return []（不是 throw）：可計秒數為 0
      //（key 已存在或區間已計入），commit 保留 dedup key；改成 throw
      // 會 rollback 使 key 未被消耗、整批重排，下次重算仍是 0。
      if (aggregated.length === 0) return [];
      const clamped = await clampToDailyCap(tx, aggregated);
      // 當日實測已達上限：超額秒數捨棄，dedup key 同樣保留，重送也不補。
      if (clamped.length === 0) return [];
      await writeDailyAndLifetime(tx, clamped);
      return clamped;
    },
    { maxWait: 6000, timeout: 15000 }
  );
}

// flushEntries 階段 1：取 advisory lock + 資格過濾。必須是 tx 的第一個呼叫（鎖序 advisory → viewers FOR SHARE，與刪除 tx 互斥）。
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
  // 沒有設定列 = 開關預設全開（同意由版本閘門擋），所以用 NOT EXISTS；子查詢不影響
  // FOR SHARE 與刪除 tx 的互斥。
  // 界線欄位一併取回：consentedAt（同意時刻）、collectionResumedAt
  // （暫停→恢復）、dailyWatchTimeResumedAt（每日開關關→開）取較晚者，
  // 起點早於界線的區段整段拒收。只看送達當下狀態擋不住 token 過期
  // 期間本機暫存、恢復/同意後才重送的舊區段。每日界線用純量子查詢
  // 取：LEFT JOIN 會讓 FOR SHARE 撞外連接可空側（0A000）整批失敗，
  // 子查詢不加 consents 的鎖序，鎖仍只在 viewers。
  const eligibleRows = await tx.$queryRaw<
    Array<
      Pick<Viewer, "id" | "consentedAt" | "collectionResumedAt"> &
        Pick<ViewerPrivacyConsent, "dailyWatchTimeResumedAt">
    >
  >(Prisma.sql`
  SELECT id, "consentedAt", "collectionResumedAt",
    (SELECT c."dailyWatchTimeResumedAt" FROM viewer_privacy_consents c
     WHERE c."viewerId" = viewers.id) AS "dailyWatchTimeResumedAt"
  FROM viewers
  WHERE id IN (${Prisma.join(viewerIds.map((id) => Prisma.sql`${id}::text`))})
    AND "collectionPaused" = false
    AND "isAnonymized" = false
    AND "consentedAt" IS NOT NULL AND COALESCE("consentVersion", 1) >= ${consentVersionThreshold()}
    AND NOT EXISTS (
      SELECT 1 FROM viewer_privacy_consents c
      WHERE c."viewerId" = viewers.id AND c."collectDailyWatchTime" = false
    )
  ORDER BY id
  FOR SHARE
`);
  // 每位 viewer 的收集界線（ms）：三個時刻取較晚者，null 不設界線
  //（舊資料/從未轉換不誤殺）。跨界區段整段拒收不裁切：秒數是心跳數
  // 推估，不知道哪幾拍落在界線哪側，裁切是假精度；正常區段約 60 秒，
  // 每次恢復至多少一兩段。界線再加時鐘校正門檻的邊際：門檻內的
  // skew 不校正，客戶端時鐘偏快時起點會比真實時間晚最多約 10 秒，
  // 界線前的區段可能因此越過界線；加邊際擋下這類區段，寧可多丟一段。
  const boundMsByViewerId = new Map<string, number>();
  for (const row of eligibleRows) {
    const boundMs = Math.max(
      ...[row.consentedAt, row.collectionResumedAt, row.dailyWatchTimeResumedAt]
        .filter((value): value is Date => value instanceof Date)
        .map((value) => value.getTime()),
      Number.NEGATIVE_INFINITY
    );
    if (Number.isFinite(boundMs)) {
      boundMsByViewerId.set(row.id, boundMs + HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS);
    }
  }
  const eligibleViewerIds = new Set(eligibleRows.map((row) => row.id));
  const eligible = allPending.filter((pending) => {
    if (!eligibleViewerIds.has(pending.viewerId)) return false;
    const boundMs = boundMsByViewerId.get(pending.viewerId);
    return boundMs === undefined || pending.heartbeatTimestamp.getTime() >= boundMs;
  });
  const filteredCount = allPending.length - eligible.length;
  if (filteredCount > 0) {
    logger.debug(
      "EXTENSION",
      `Heartbeat flush 過濾掉 ${filteredCount} 筆已暫停/已刪除/未同意或早於收集界線的心跳`
    );
  }
  return eligible;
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
  // 3. dedup INSERT（存未來裁剪後的區間；注意 heartbeatTimestamp 用 ::timestamp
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
  // 每日上限只約束實測（measured）總量：上限防的是跨頻道偽造心跳，
  // 聊天推算本來就不受它限制；若推算也佔額度，推算總和超過上限時
  // 其他頻道的真心跳會被整批裁掉且 dedup key 已消耗、救不回來。
  // 既有列先正規化再計：拆欄 migration 與換版之間舊碼只寫
  // watchSeconds，source='extension' 且 watchSeconds 大於兩欄較大者
  // 的列，watchSeconds 就是當時的實測總量。
  const dailyViewerIds = Array.from(new Set(aggregated.map((p) => p.viewerId)));
  const dailyDates = Array.from(new Set(aggregated.map((p) => p.date.toISOString().slice(0, 10))));
  const existingDailyRows = await tx.$queryRaw<
    Array<
      Pick<
        ViewerChannelDailyStat,
        | "viewerId"
        | "date"
        | "watchSeconds"
        | "measuredWatchSeconds"
        | "estimatedWatchSeconds"
        | "source"
      >
    >
  >(Prisma.sql`
  SELECT "viewerId", date, "watchSeconds", "measuredWatchSeconds",
         "estimatedWatchSeconds", source
  FROM viewer_channel_daily_stats
  WHERE "viewerId" IN (${Prisma.join(dailyViewerIds.map((id) => Prisma.sql`${id}::text`))})
    AND date IN (${Prisma.join(dailyDates.map((d) => Prisma.sql`${d}::date`))})
`);
  const measuredByDay = new Map<string, number>();
  for (const row of existingDailyRows) {
    const dayKey = `${row.viewerId}:${new Date(row.date).toISOString().slice(0, 10)}`;
    const normalizedMeasured =
      row.source === "extension" &&
      row.watchSeconds > Math.max(row.measuredWatchSeconds, row.estimatedWatchSeconds)
        ? Math.max(row.measuredWatchSeconds, row.watchSeconds)
        : row.measuredWatchSeconds;
    measuredByDay.set(dayKey, (measuredByDay.get(dayKey) ?? 0) + normalizedMeasured);
  }
  const remainingByDay = new Map<string, number>();
  for (const [dayKey, measured] of measuredByDay) {
    remainingByDay.set(dayKey, HEARTBEAT_DAILY_VIEWER_CAP_SECONDS - measured);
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
  const lifetimeIncrements = buildLifetimeIncrements(clamped, dailyDeltas);
  await upsertLifetimeStats(tx, lifetimeIncrements);
}

async function upsertDailyStats(
  tx: Prisma.TransactionClient,
  clamped: PendingHeartbeat[]
): Promise<DailyStatDelta[]> {
  // 實測只累加 measured 欄，estimated 保留不動，有效值取較大：
  // 早上聊天推算、晚上少量實測時，總數不會被少量實測蓋小。
  // 寫入前先正規化既有列：拆欄 migration 與換版（或回滾）之間
  // 舊碼只寫 watchSeconds，watchSeconds 大於兩欄較大者代表兩欄
  // 過期，依 source 把 watchSeconds 併回對應欄，否則新碼一寫
  // 就把舊時數蓋掉。SET 右側讀到的是舊值，運算式須完整重複。
  // measured 以 GREATEST 包 LEAST：上限調低時既有實測不下降。
  const dailyRows = clamped.map(
    (pending) =>
      Prisma.sql`(${randomUUID()}::text, ${pending.viewerId}::text, ${pending.channelId}::text, ${pending.date}::date, ${
        pending.watchSeconds
      }::integer, ${pending.watchSeconds}::integer, ${"extension"}::text, ${new Date()}::timestamptz)`
  );
  const dailyKeys = clamped.map(
    (pending) =>
      Prisma.sql`(${pending.viewerId}::text, ${pending.channelId}::text, ${pending.date}::date)`
  );
  const normalizedMeasured = Prisma.sql`CASE
    WHEN viewer_channel_daily_stats.source = 'extension'
      AND viewer_channel_daily_stats."watchSeconds" > GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."estimatedWatchSeconds"
      )
      THEN GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."watchSeconds"
      )
    ELSE viewer_channel_daily_stats."measuredWatchSeconds"
  END`;
  const normalizedEstimated = Prisma.sql`CASE
    WHEN viewer_channel_daily_stats.source <> 'extension'
      AND viewer_channel_daily_stats."watchSeconds" > GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."estimatedWatchSeconds"
      )
      THEN viewer_channel_daily_stats."watchSeconds"
    ELSE viewer_channel_daily_stats."estimatedWatchSeconds"
  END`;
  const newMeasured = Prisma.sql`GREATEST(
    ${normalizedMeasured},
    LEAST(
      (${normalizedMeasured}) + excluded."measuredWatchSeconds",
      ${HEARTBEAT_DAILY_VIEWER_CAP_SECONDS}::integer
    )
  )`;

  // lifetime 加 daily 有效值的變化量（floor 差），不是原始秒數：
  // 推算大於實測時有效值不變、增量為 0，實測追過推算後才開始計。
  // old 與 up 在同一條語句、共用一個 snapshot，old 看到的是寫入前的值。
  return tx.$queryRaw<DailyStatDelta[]>(Prisma.sql`
  WITH old AS (
    SELECT "viewerId", "channelId", date,
      GREATEST("watchSeconds", "measuredWatchSeconds", "estimatedWatchSeconds")
        AS "watchSeconds"
    FROM viewer_channel_daily_stats
    WHERE ("viewerId", "channelId", date) IN (VALUES ${Prisma.join(dailyKeys)})
  ),
  up AS (
    INSERT INTO viewer_channel_daily_stats
      (id, "viewerId", "channelId", date, "watchSeconds", "measuredWatchSeconds",
       source, "updatedAt")
    VALUES ${Prisma.join(dailyRows)}
    ON CONFLICT("viewerId", "channelId", date) DO UPDATE SET
      "measuredWatchSeconds" = ${newMeasured},
      "estimatedWatchSeconds" = ${normalizedEstimated},
      "watchSeconds" = GREATEST(${newMeasured}, ${normalizedEstimated}),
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
