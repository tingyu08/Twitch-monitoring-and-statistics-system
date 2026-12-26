/**
 * Cron Job: 每日訊息聚合任務
 *
 * 功能：
 * - 從 ViewerChannelMessage 表聚合資料到 ViewerChannelMessageDailyAgg 表
 * - 統計每日的留言數、訂閱數、Cheers 數等
 *
 * 排程：每小時執行一次
 *
 * 設計（第 1 輪審查 #2 的共識修復：雙寫聚合造成約 2 倍重複計算）：
 * - 歷史問題：即時 flush（viewer-message.repository.ts）與本 job 都用 increment
 *   upsert 寫同一張 daily aggs 表，同一則訊息被算兩次。
 * - 現在只有 flush 寫「開放中」的當天；本 job 只用 replace 重算「已關閉」的完整
 *   UTC 日，原始訊息表是唯一依據。replace 是冪等的，重算結果只取決於原始表。
 * - 已關閉的定義：該日結束後再經過 CLOSED_DAY_BUFFER_MS（預設 1 小時），避免
 *   replace 跟延遲 flush 競態。每次執行除了水印之後的日子，也重算最近
 *   RECENT_CLOSED_DAYS_TO_RECHECK 個已關閉日，自我修復遲到的訊息。
 * - 每天在自己的 transaction 內先 DELETE 該日舊列再 INSERT 重算結果：清掉
 *   cascade 刪除留下的殘列，也清掉 flush 寫入的當日列（原始表才是唯一依據）。
 *   水印在同一 transaction 內逐日推進，中途失敗不必重做已完成的日子。
 * - 第 6 輪審查 VY（PERF-2）：重算前先用單一語句 diff 比對既有 agg 與
 *   原始表重算結果，完全一致就整日跳過、不寫入。原先每小時無條件
 *   DELETE+INSERT 最近兩個已關閉日，所有列的 updatedAt 每小時被刷新，
 *   每日 lifetime job 以 updatedAt >= now-26h 收集增量配對，等於每天把
 *   最近數日的全部配對重算一遍。有差異時也改列級修正：只 DELETE 孤兒列、
 *   INSERT ... ON CONFLICT 只更新計數真的不同的列（IS DISTINCT FROM），
 *   沒變的列 id/updatedAt 都不動。水印同理：已達該日結束就不重寫。
 * - 水印 key 為 message_agg_last_closed_day，值是「已處理的最新已關閉日的結束
 *   時間」。舊 key message_agg_last_aggregated_at 只在第一次執行時讀一次做遷移
 *   （往下取到當天 UTC 午夜），之後不再使用。
 * - 多實例部署：每天用 pg_try_advisory_xact_lock（key 依日期而定）序列化；
 *   拿不到鎖就跳過本輪剩下的日子，下次執行再試。
 * - 日期一律以 UTC 日為準，寫入的 date 直接用 dayStart 參數，不從 timestamp
 *   推算，避免 session 時區影響（date 欄位在 Prisma schema 是不帶時區的
 *   timestamp，flush 寫入的是 UTC 午夜，兩邊以此對齊）。
 *
 * 部署順序（重要）：
 * 1. 先部署新版 job，確認至少跑過一輪且舊的 increment 寫入不再執行。
 * 2. 再手動重建歷史資料（見 rebuildDailyMessageAggs）：最近 90 天內的已關閉日。
 *    超過 90 天的原始訊息已被 data-retention job 刪除，無法重建。
 * 3. 重建後再跑一次完整 lifetime 更新（runLifetimeStatsUpdate(true)）：每日增量
 *    lifetime job 用 GREATEST（preventDecreases），不會把已被翻倍的 lifetime
 *    總數降回來，只有完整更新會用修正後的 daily aggs 覆寫。
 * 注意：viewer_channel_daily_stats 只有 flush 在寫，job 不碰它，本次不處理。
 */

import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { withQueryLabel } from "../db/query-label";
import { logger } from "../utils/logger";
import { awaitCronJitter } from "../utils/cron-task";
import { isStatementTimeoutError, isTransientDbError } from "../utils/db-errors";
import { RAW_MESSAGE_RETENTION_DAYS } from "../constants";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { armJobStuckWatchdog, HOURLY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";

const LAST_CLOSED_DAY_KEY = "message_agg_last_closed_day";
const LEGACY_LAST_AGGREGATED_AT_KEY = "message_agg_last_aggregated_at";
const AGGREGATE_DAILY_MESSAGES_CRON = readEnv("AGGREGATE_DAILY_MESSAGES_CRON") ?? "15 * * * *";
const CRON_JITTER_MAX_MS = readEnv("AGGREGATE_DAILY_MESSAGES_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "aggregate-daily-messages";

/** 某日結束後要再等這麼久才視為已關閉（避免 replace 跟延遲 flush 競態） */
const CLOSED_DAY_BUFFER_MS = 60 * 60 * 1000;
/** 每次執行除了水印之後的日子，也重算最近這麼多個已關閉日 */
const RECENT_CLOSED_DAYS_TO_RECHECK = 2;
/** 原始訊息保留天數見 constants（RI 共用） */
/** 單次執行最多處理的天數；其餘留待下次執行（水印逐日推進，不會漏） */
const MAX_DAYS_PER_RUN = 90;
/** advisory lock key 基礎值；實際 key 為 base + 自 epoch 起的天數 */
const ADVISORY_LOCK_KEY_BASE = 100000000;

const DAY_MS = 24 * 60 * 60 * 1000;
// 第 6 輪審查 BV：每日聚合 interactive transaction 明確設定 timeout/maxWait
// （比照 viewer-message.repository），不依賴 Prisma 預設（timeout 5s / maxWait 2s）。
const AGGREGATE_DAY_TX_OPTIONS = { maxWait: 6000, timeout: 15000 } as const;

let isAggregating = false;

type AggregationTx = Prisma.TransactionClient;

function utcDayStart(date: Date): Date {
  const dayStart = new Date(date.getTime());
  dayStart.setUTCHours(0, 0, 0, 0);
  return dayStart;
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** 最晚的已關閉 UTC 日起點：該日結束 + 緩衝 <= now */
function getLastClosedDayStart(now: Date): Date {
  const todayStart = utcDayStart(now);
  if (now.getTime() >= todayStart.getTime() + CLOSED_DAY_BUFFER_MS) {
    return addUtcDays(todayStart, -1);
  }
  return addUtcDays(todayStart, -2);
}

/** 原始訊息保留期內第一個完整無缺的 UTC 日起點 */
function getFirstIntactDayStart(now: Date): Date {
  const cutoff = new Date(now.getTime() - RAW_MESSAGE_RETENTION_DAYS * DAY_MS);
  const cutoffDayStart = utcDayStart(cutoff);
  // retention 刪的是 timestamp < cutoff 的訊息；cutoff 當天若非整點午夜，當天資料不完整
  return cutoffDayStart.getTime() < cutoff.getTime()
    ? addUtcDays(cutoffDayStart, 1)
    : cutoffDayStart;
}

/**
 * 讀取下一個尚未處理的 UTC 日起點。
 * 新水印的值是「已處理的最新已關閉日的結束時間」，往下取整後即為下一日起點；
 * 舊 key 第一次執行時讀一次做遷移（舊值是某個時間點，往下取到當天 UTC 午夜）。
 */
interface WatermarkState {
  /** 下一個尚未處理的 UTC 日起點（= 水印值往下取整）；null 表示無可用水印 */
  nextDayStart: Date | null;
  /**
   * 新 key 的水印值本身是否可用。VY：水印已達該日結束時不重寫（空更新
   * 防護），但新 key 缺失/損壞/只剩舊 key 時必須寫一次，否則之後每輪
   * 都從舊 key 或 recheck 窗口推算，停機超過窗口會靜默漏日。
   */
  watermarkValid: boolean;
}

async function readWatermarkState(now: Date): Promise<WatermarkState> {
  // YY：唯讀查詢加逾時讓該輪自己結束（每日 tx 寫入不包，交看門狗）
  const setting = await withTimeout(
    prisma.systemSetting.findUnique({
      where: { key: LAST_CLOSED_DAY_KEY },
      select: { value: true },
    }),
    API_TIMEOUT_MS.LONG,
    "aggregate watermark query timed out"
  );
  const parsed = setting ? new Date(setting.value) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) {
    return { nextDayStart: utcDayStart(parsed), watermarkValid: true };
  }

  const legacy = await withTimeout(
    prisma.systemSetting.findUnique({
      where: { key: LEGACY_LAST_AGGREGATED_AT_KEY },
      select: { value: true },
    }),
    API_TIMEOUT_MS.LONG,
    "aggregate legacy watermark query timed out"
  );
  const legacyParsed = legacy ? new Date(legacy.value) : null;
  if (legacyParsed && !Number.isNaN(legacyParsed.getTime()) && legacyParsed <= now) {
    return { nextDayStart: utcDayStart(legacyParsed), watermarkValid: false };
  }

  return { nextDayStart: null, watermarkValid: false };
}

/**
 * VY（PERF-2）：單一語句比對某日既有 agg 與原始表重算結果是否一致。
 * 單一語句 = 單一快照；flush 在同一交易寫 raw 與 agg，快照內兩邊一致，
 * 無差異跳過寫入是安全的。日期條件放在兩側 CTE 內，FULL OUTER JOIN 後
 * 只比對鍵與七個計數欄；任一側缺列（缺 agg 列/孤兒列/匿名化 viewer 的
 * 殘留列）或計數不同（IS DISTINCT FROM，totalBits 為 NULL 也算不同、
 * 修一次寫回數字後收斂）即 mismatch。export 給 pg 測試做 EXPLAIN 斷言。
 */
export function buildDailyAggDiffSql(dayStart: Date): Prisma.Sql {
  const dayEnd = addUtcDays(dayStart, 1);
  const dayStartStr = dayStart.toISOString().slice(0, 19).replace("T", " ");
  const dayEndStr = dayEnd.toISOString().slice(0, 19).replace("T", " ");
  return Prisma.sql`
    SELECT EXISTS (
      WITH recomputed AS (
        SELECT
          m."viewerId" AS "viewerId",
          m."channelId" AS "channelId",
          COUNT(*) AS "totalMessages",
          SUM(CASE WHEN m."messageType" = 'CHAT' THEN 1 ELSE 0 END) AS "chatMessages",
          SUM(CASE WHEN m."messageType" = 'SUBSCRIPTION' THEN 1 ELSE 0 END) AS subscriptions,
          SUM(CASE WHEN m."messageType" = 'CHEER' THEN 1 ELSE 0 END) AS cheers,
          SUM(CASE WHEN m."messageType" = 'GIFT_SUBSCRIPTION' THEN 1 ELSE 0 END) AS "giftSubs",
          SUM(CASE WHEN m."messageType" = 'RAID' THEN 1 ELSE 0 END) AS raids,
          SUM(CASE WHEN m."messageType" = 'CHEER' THEN COALESCE(m."bitsAmount", 0) ELSE 0 END)
            AS "totalBits"
        FROM viewer_channel_messages m
        JOIN viewers v ON v.id = m."viewerId" AND NOT v."isAnonymized"
        WHERE m.timestamp >= ${dayStartStr}::timestamp
          AND m.timestamp < ${dayEndStr}::timestamp
        GROUP BY m."viewerId", m."channelId"
      ),
      existing AS (
        SELECT "viewerId", "channelId", "totalMessages", "chatMessages",
               subscriptions, cheers, "giftSubs", raids, "totalBits"
        FROM viewer_channel_message_daily_aggs
        WHERE date = ${dayStartStr}::timestamp
      )
      SELECT 1
      FROM recomputed r
      FULL OUTER JOIN existing e
        ON e."viewerId" = r."viewerId" AND e."channelId" = r."channelId"
      WHERE e."viewerId" IS NULL
         OR r."viewerId" IS NULL
         OR e."totalMessages" IS DISTINCT FROM r."totalMessages"
         OR e."chatMessages" IS DISTINCT FROM r."chatMessages"
         OR e.subscriptions IS DISTINCT FROM r.subscriptions
         OR e.cheers IS DISTINCT FROM r.cheers
         OR e."giftSubs" IS DISTINCT FROM r."giftSubs"
         OR e.raids IS DISTINCT FROM r.raids
         OR e."totalBits" IS DISTINCT FROM r."totalBits"
    ) AS mismatch
  `;
}

/**
 * 以原始訊息表為唯一依據，修正某一完整 UTC 日的聚合。
 * VY：先 diff（無鎖、單一語句），一致就整日跳過、不動任何列的
 * updatedAt；有差異才鎖 viewer 聯集做列級修正——只 DELETE 孤兒列，
 * INSERT ... ON CONFLICT 只更新計數真的不同的列。呼叫前須已取得該日
 * 的 advisory lock；回傳實際變更（刪除+寫入）的列數。
 */
async function replaceDay(tx: AggregationTx, dayStart: Date): Promise<number> {
  const dayEnd = addUtcDays(dayStart, 1);
  // 第 4 輪審查 Z：date/timestamp 是不帶時區的 timestamp，用 UTC 字串參數
  // ::timestamp 解析，結果不依賴 session TimeZone，也不依賴 pg adapter
  // 怎麼送 Date 參數的型別。DELETE 靠 date 索引（20261211193000 migration）。
  const dayStartStr = dayStart.toISOString().slice(0, 19).replace("T", " ");
  const dayEndStr = dayEnd.toISOString().slice(0, 19).replace("T", " ");

  // VY：diff 在 FOR SHARE 之前——無差異就不寫入，也不需要鎖 viewer 列
  // （原先每小時鎖兩天內所有 viewer，擋住 viewers 的 UPDATE）。回傳
  // 異常（非 false）一律走修正路徑，寧可多寫不可漏修。
  // AEJ（#9）：慢查詢歸因標籤（其餘 raw 靠 SQL 指紋分開）。
  const diffRows = await withQueryLabel("aggregate-daily:diff", () =>
    tx.$queryRaw<Array<{ mismatch: boolean }>>(buildDailyAggDiffSql(dayStart))
  );
  if (diffRows[0]?.mismatch === false) {
    return 0;
  }

  // 第 6 輪審查 EV：INSERT 前先 FOR SHARE 鎖當日訊息的 viewers（M6
  // invariant），只納入未匿名化者；否則刪帳 tx 在聚合 commit 前完成時，
  // 聚合列會替匿名化 viewer 重建且舊天數不再重算、永久殘留。
  // 第 6 輪審查 OQ：鎖序須與清除/刪帳一致（先鎖 viewer、再動 agg），
  // 否則 DELETE 先鎖 agg 列、再等 viewer FOR SHARE，與先鎖 viewer
  // 再刪 agg 的清除/刪帳交易互等死鎖（被中止者可能是清除/刪帳）。
  // 鎖的範圍涵蓋當日有訊息與當日已有 agg 列的 viewer 聯集（含已
  // 匿名化者，刪帳 tx 同樣先鎖其 viewer 列），ORDER BY id 防多列
  // 鎖序不一致；eligible 只取未匿名化者。
  const lockedRows = await tx.$queryRaw<Array<{ id: string; isAnonymized: boolean }>>(
    Prisma.sql`
    SELECT id, "isAnonymized" FROM viewers
    WHERE id IN (
      SELECT DISTINCT "viewerId" FROM viewer_channel_messages
      WHERE timestamp >= ${dayStartStr}::timestamp AND timestamp < ${dayEndStr}::timestamp
      UNION
      SELECT DISTINCT "viewerId" FROM viewer_channel_message_daily_aggs
      WHERE date = ${dayStartStr}::timestamp
    )
    ORDER BY id
    FOR SHARE
  `
  );

  // QO：動 agg 前依 (viewerId, channelId) 順序 FOR UPDATE 鎖列，與 flush
  // upsert 排序上鎖一致，避免遲到批次與整日修正互等死鎖；VY 列級修正
  // 下這步同時保證 EXCLUDED 快照不會蓋掉剛 commit 的 flush 增量
  // （flush 的 upsert 會等我們 commit 後才累加）。
  // RI：鎖列與刪除限定鎖到的 viewer（含匿名化者）；鎖後才首次出現的
  // viewer 新列不刪，INSERT 快照未含他也不會少算永久（下輪 diff 補）。
  const lockedViewerIds = lockedRows.map((row) => row.id);
  let changedRows = 0;
  if (lockedViewerIds.length > 0) {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM viewer_channel_message_daily_aggs
      WHERE date = ${dayStartStr}::timestamp
        AND "viewerId" = ANY(${lockedViewerIds}::text[])
      ORDER BY "viewerId", "channelId"
      FOR UPDATE
    `);
    // VY：只刪孤兒列（無合格原始訊息：cascade 殘列、flush 寫入但原始
    // 已刪、匿名化 viewer 的殘留列），其餘列原地保留 id/updatedAt。
    const deletedRows = await tx.$executeRaw(Prisma.sql`
      DELETE FROM viewer_channel_message_daily_aggs a
      WHERE a.date = ${dayStartStr}::timestamp
        AND a."viewerId" = ANY(${lockedViewerIds}::text[])
        AND NOT EXISTS (
          SELECT 1
          FROM viewer_channel_messages m
          JOIN viewers v ON v.id = m."viewerId" AND NOT v."isAnonymized"
          WHERE m."viewerId" = a."viewerId"
            AND m."channelId" = a."channelId"
            AND m.timestamp >= ${dayStartStr}::timestamp
            AND m.timestamp < ${dayEndStr}::timestamp
        )
    `);
    changedRows += Number(deletedRows);
  }

  const eligibleViewerIds = lockedRows.filter((row) => !row.isAnonymized).map((row) => row.id);
  if (eligibleViewerIds.length === 0) {
    return changedRows;
  }

  const writtenRows = await tx.$executeRaw(Prisma.sql`
    INSERT INTO viewer_channel_message_daily_aggs (
      id,
      "viewerId",
      "channelId",
      date,
      "totalMessages",
      "chatMessages",
      subscriptions,
      cheers,
      "giftSubs",
      raids,
      "totalBits",
      "updatedAt"
    )
    SELECT
      gen_random_uuid()::text AS id,
      "viewerId",
      "channelId",
      ${dayStartStr}::timestamp AS date,
      COUNT(*) AS "totalMessages",
      SUM(CASE WHEN "messageType" = 'CHAT' THEN 1 ELSE 0 END) AS "chatMessages",
      SUM(CASE WHEN "messageType" = 'SUBSCRIPTION' THEN 1 ELSE 0 END) AS subscriptions,
      SUM(CASE WHEN "messageType" = 'CHEER' THEN 1 ELSE 0 END) AS cheers,
      SUM(CASE WHEN "messageType" = 'GIFT_SUBSCRIPTION' THEN 1 ELSE 0 END) AS "giftSubs",
      SUM(CASE WHEN "messageType" = 'RAID' THEN 1 ELSE 0 END) AS raids,
      SUM(CASE WHEN "messageType" = 'CHEER' THEN COALESCE("bitsAmount", 0) ELSE 0 END) AS "totalBits",
      CURRENT_TIMESTAMP AS "updatedAt"
    FROM viewer_channel_messages
    WHERE timestamp >= ${dayStartStr}::timestamp AND timestamp < ${dayEndStr}::timestamp
      AND "viewerId" = ANY(${eligibleViewerIds}::text[])
    GROUP BY "viewerId", "channelId"
    -- PV：遲到訊息在鎖定後、INSERT 前由 flush 寫入同日 agg 列時，
    -- 取代語意覆寫而非撞唯一鍵整輪失敗。EXCLUDED 為 INSERT 開始快照，
    -- 可能暫時少算該筆 flush，靠 RECENT_CLOSED_DAYS_TO_RECHECK 的
    -- diff 重檢補回；PW 註記：重算窗口天數必須大於 flush 最大重試
    -- 延遲，不可調成 1。
    -- VY：計數完全相同就不更新，updatedAt 不被空更新刷新（lifetime
    -- job 的 updatedAt 增量窗口才不會被每小時重檢灌滿）。
    ON CONFLICT ("viewerId", "channelId", date) DO UPDATE SET
      "totalMessages" = EXCLUDED."totalMessages",
      "chatMessages" = EXCLUDED."chatMessages",
      subscriptions = EXCLUDED.subscriptions,
      cheers = EXCLUDED."cheers",
      "giftSubs" = EXCLUDED."giftSubs",
      raids = EXCLUDED.raids,
      "totalBits" = EXCLUDED."totalBits",
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE viewer_channel_message_daily_aggs."totalMessages"
            IS DISTINCT FROM EXCLUDED."totalMessages"
       OR viewer_channel_message_daily_aggs."chatMessages"
            IS DISTINCT FROM EXCLUDED."chatMessages"
       OR viewer_channel_message_daily_aggs.subscriptions
            IS DISTINCT FROM EXCLUDED.subscriptions
       OR viewer_channel_message_daily_aggs.cheers
            IS DISTINCT FROM EXCLUDED.cheers
       OR viewer_channel_message_daily_aggs."giftSubs"
            IS DISTINCT FROM EXCLUDED."giftSubs"
       OR viewer_channel_message_daily_aggs.raids
            IS DISTINCT FROM EXCLUDED.raids
       OR viewer_channel_message_daily_aggs."totalBits"
            IS DISTINCT FROM EXCLUDED."totalBits"
  `);

  return changedRows + Number(writtenRows);
}

/**
 * 在某日的 transaction 內取得跨實例鎖。拿不到表示另一實例正在處理同一天，
 * 呼叫端應跳過本輪剩下的日子（下次執行再試），不要讓兩個實例同時 DELETE+INSERT
 * 同一天而觸發唯一鍵衝突。
 */
async function tryAcquireDayLock(tx: AggregationTx, dayStart: Date): Promise<boolean> {
  const lockKey = ADVISORY_LOCK_KEY_BASE + Math.floor(dayStart.getTime() / DAY_MS);
  const rows = await tx.$queryRaw<Array<{ locked: boolean }>>(
    Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockKey}) AS locked`
  );
  return rows[0]?.locked === true;
}

// QP：單日交易遇死鎖/暫時性錯誤重試一次（QO 排序鎖列降低但不完全消除
// 與遲到 flush 新鍵插入的互等），不計入熔斷失敗。AEZ：57014 排除——
// 本重試零延遲，剛被 statement_timeout 砍掉的整日交易立刻重跑只會
// 再占一輪逾時；本 job 每小時重跑，未完成日下輪自然重做。
async function runDayTransaction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!isTransientDbError(error) || isStatementTimeoutError(error)) throw error;
    logger.warn("Cron", "每日聚合交易暫時性錯誤，重試一次", error);
    return fn();
  }
}

/**
 * VY：水印只在真的需要推進/修復時才寫。recheck 舊日時水印早已超過該日
 * 結束，原先每小時把水印往回寫再往前（空更新）；但水印缺失/損壞/指向
 * 未來（晚於最新已關閉日的結束）時必須無條件寫回，維持自癒——若用
 * SQL 的 WHERE value < EXCLUDED 擋，損壞或未來水印會永遠卡住、停機
 * 超過 recheck 窗口就靜默漏日。回傳是否已寫入，呼叫端在 commit 後才
 * 更新本地水印狀態。
 */
async function processDay(
  tx: AggregationTx,
  dayStart: Date,
  watermark: WatermarkState,
  lastClosedDayStart: Date
): Promise<{ changedRows: number; watermarkWritten: boolean }> {
  const changedRows = await replaceDay(tx, dayStart);
  const dayEnd = addUtcDays(dayStart, 1);
  const watermarkInFuture =
    watermark.nextDayStart !== null &&
    watermark.nextDayStart.getTime() > addUtcDays(lastClosedDayStart, 1).getTime();
  const needsWrite =
    !watermark.watermarkValid ||
    watermarkInFuture ||
    watermark.nextDayStart === null ||
    dayEnd.getTime() > watermark.nextDayStart.getTime();
  if (needsWrite) {
    await tx.systemSetting.upsert({
      where: { key: LAST_CLOSED_DAY_KEY },
      create: { key: LAST_CLOSED_DAY_KEY, value: dayEnd.toISOString() },
      update: { value: dayEnd.toISOString() },
    });
  }
  return { changedRows, watermarkWritten: needsWrite };
}

/**
 * 執行訊息聚合：以 replace 重算已關閉的完整 UTC 日。
 * 每次處理水印之後尚未處理的日子，並重算最近已關閉的幾天以自我修復遲到訊息；
 * 空白的日子（當天完全沒有訊息）也會推進水印並清掉殘留列。
 */
export async function aggregateDailyMessages(): Promise<void> {
  // ADP（rescore-2 #10）：批次 job 走 job 連線池
  if (!isBackgroundDbContext()) {
    return runWithBackgroundDb(() => aggregateDailyMessages());
  }
  if (isAggregating) {
    logger.warn("Cron", "訊息聚合仍在進行中，略過本次觸發");
    return;
  }

  isAggregating = true;
  const startTime = Date.now();
  logger.info("Cron", "開始執行每日訊息聚合任務... (replace 模式，僅處理已關閉的 UTC 日)");

  if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
    logger.warn("Cron", "訊息聚合任務暫停中（circuit breaker），跳過本輪");
    isAggregating = false;
    return;
  }

  // WV（ERR-2）：計數提到 try 外，外層 catch 也能如實記錄。
  let processedDays = 0;
  let incomplete = false;
  // YY：卡住看門狗（熔斷略過路徑在上方已 return、不啟動；手動
  // rebuildDailyMessageAggs 不啟動——人工操作合法時長由操作者看著）
  let stage = "讀取水印";
  const disarmWatchdog = armJobStuckWatchdog(
    JOB_CIRCUIT_BREAKER_NAME,
    HOURLY_JOB_STUCK_MS,
    () => stage
  );
  try {
    const now = new Date();
    const lastClosedDayStart = getLastClosedDayStart(now);
    const firstIntactDayStart = getFirstIntactDayStart(now);
    const watermark = await readWatermarkState(now);
    const recheckStart = addUtcDays(lastClosedDayStart, -(RECENT_CLOSED_DAYS_TO_RECHECK - 1));
    let startDay = watermark.nextDayStart === null ? recheckStart : watermark.nextDayStart;
    if (startDay.getTime() > recheckStart.getTime()) {
      startDay = recheckStart;
    }
    if (startDay.getTime() < firstIntactDayStart.getTime()) {
      startDay = firstIntactDayStart;
    }

    let upsertCount = 0;
    let dayCursor = startDay;

    while (
      dayCursor.getTime() <= lastClosedDayStart.getTime() &&
      processedDays < MAX_DAYS_PER_RUN
    ) {
      const dayStart = dayCursor;
      stage = `聚合 ${dayStart.toISOString().slice(0, 10)}`;
      let lockAcquired = false;
      let dayChangedRows = 0;
      let watermarkWritten = false;

      await runDayTransaction(() =>
        prisma.$transaction(async (tx) => {
          lockAcquired = await tryAcquireDayLock(tx, dayStart);
          if (!lockAcquired) {
            return;
          }
          const dayResult = await processDay(tx, dayStart, watermark, lastClosedDayStart);
          dayChangedRows = dayResult.changedRows;
          watermarkWritten = dayResult.watermarkWritten;
        }, AGGREGATE_DAY_TX_OPTIONS)
      );

      if (!lockAcquired) {
        incomplete = true;
        logger.warn(
          "Cron",
          `訊息聚合：${dayStart.toISOString().slice(0, 10)} 已有其他實例在處理，跳過本輪剩下的日子`
        );
        break;
      }

      // VY：本地水印狀態在該日 transaction commit 後才更新；重試時
      // processDay 讀到的仍是 commit 前的狀態，判斷冪等。
      if (watermarkWritten) {
        watermark.nextDayStart = addUtcDays(dayStart, 1);
        watermark.watermarkValid = true;
      }
      upsertCount += dayChangedRows;
      processedDays += 1;
      dayCursor = addUtcDays(dayCursor, 1);
    }

    // WV（ERR-2）：還有已關閉日沒處理（鎖被占/達 MAX_DAYS_PER_RUN
    // 上限）算 incomplete，不可記完整成功。
    if (dayCursor.getTime() <= lastClosedDayStart.getTime()) {
      incomplete = true;
    }
    const duration = Date.now() - startTime;
    if (processedDays === 0) {
      logger.info("Cron", `沒有需要聚合的已關閉日期 (耗時 ${duration}ms)`);
    } else {
      logger.info(
        "Cron",
        `訊息聚合完成: ${processedDays} 天、${upsertCount} 筆記錄已變更 (耗時 ${duration}ms)`
      );
    }
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: processedDays,
      failed: 0,
      incomplete,
    });
    recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
  } catch (error) {
    logger.error("Cron", "訊息聚合失敗:", error);
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: processedDays,
      failed: 1,
      incomplete,
      error,
    });
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    throw error;
  } finally {
    disarmWatchdog();
    isAggregating = false;
  }
}

/**
 * 手動重建指定範圍的每日訊息聚合（部署後修復歷史翻倍資料用）。
 * 只接受已關閉的完整 UTC 日，且範圍不得早於原始訊息保留期的第一個完整日
 * （更早的原始訊息已被刪除，重建會把正確數字覆寫成較小的錯誤數字）。
 * 不動水印；與排程執行共用 isAggregating 鎖，不會同時執行。
 * VY：與排程共用 diff 跳過/列級修正，insertedRows 為實際變更列數
 * （已一致的日子回 0，不再整日 DELETE+INSERT）。
 */
export async function rebuildDailyMessageAggs(
  fromDate: Date,
  toDate: Date
): Promise<{ processedDays: number; insertedRows: number }> {
  if (isAggregating) {
    throw new Error("訊息聚合正在進行中，請稍後再試");
  }

  const now = new Date();
  const fromDay = utcDayStart(fromDate);
  const toDay = utcDayStart(toDate);
  const lastClosedDayStart = getLastClosedDayStart(now);
  const firstIntactDayStart = getFirstIntactDayStart(now);

  if (fromDay.getTime() > toDay.getTime()) {
    throw new Error("重建範圍的起始日不得晚於結束日");
  }
  if (toDay.getTime() > lastClosedDayStart.getTime()) {
    throw new Error("重建範圍的結束日尚未關閉，請只重建已關閉的 UTC 日");
  }
  if (fromDay.getTime() < firstIntactDayStart.getTime()) {
    throw new Error(
      `重建範圍的起始日早於原始訊息保留期（最早可重建 ${firstIntactDayStart
        .toISOString()
        .slice(0, 10)}，原始訊息只保留 ${RAW_MESSAGE_RETENTION_DAYS} 天）`
    );
  }

  isAggregating = true;
  const startTime = Date.now();
  logger.info(
    "Cron",
    `手動重建每日訊息聚合：${fromDay.toISOString().slice(0, 10)} 至 ${toDay
      .toISOString()
      .slice(0, 10)}`
  );

  try {
    let processedDays = 0;
    let insertedRows = 0;
    let dayCursor = fromDay;

    while (dayCursor.getTime() <= toDay.getTime()) {
      const dayStart = dayCursor;
      let lockAcquired = false;
      let dayInsertedRows = 0;

      await runDayTransaction(() =>
        prisma.$transaction(async (tx) => {
          lockAcquired = await tryAcquireDayLock(tx, dayStart);
          if (!lockAcquired) {
            return;
          }
          dayInsertedRows = await replaceDay(tx, dayStart);
        }, AGGREGATE_DAY_TX_OPTIONS)
      );

      if (!lockAcquired) {
        throw new Error(
          `重建失敗：${dayStart.toISOString().slice(0, 10)} 已有其他實例在處理，請稍後再試`
        );
      }

      insertedRows += dayInsertedRows;
      processedDays += 1;
      dayCursor = addUtcDays(dayCursor, 1);
    }

    const duration = Date.now() - startTime;
    logger.info(
      "Cron",
      `手動重建完成: ${processedDays} 天、${insertedRows} 筆記錄已變更 (耗時 ${duration}ms)`
    );
    return { processedDays, insertedRows };
  } finally {
    isAggregating = false;
  }
}

/**
 * 啟動定時任務
 */
export function startMessageAggregationJob(): ScheduledTask {
  // 每小時執行一次（預設每小時第 15 分鐘）
  const task = cron.schedule(AGGREGATE_DAILY_MESSAGES_CRON, async () => {
    await awaitCronJitter(CRON_JITTER_MAX_MS);
    try {
      await aggregateDailyMessages();
    } catch (error) {
      logger.error("Cron", "訊息聚合任務執行失敗:", error);
    }
  });

  logger.info("Cron", "訊息聚合任務已啟動 (每小時執行)");
  return task;
}
