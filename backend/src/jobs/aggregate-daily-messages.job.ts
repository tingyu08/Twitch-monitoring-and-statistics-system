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
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { isTransientDbError } from "../utils/db-errors";
import { RAW_MESSAGE_RETENTION_DAYS } from "../constants";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";

const LAST_CLOSED_DAY_KEY = "message_agg_last_closed_day";
const LEGACY_LAST_AGGREGATED_AT_KEY = "message_agg_last_aggregated_at";
const AGGREGATE_DAILY_MESSAGES_CRON = process.env.AGGREGATE_DAILY_MESSAGES_CRON || "15 * * * *";
const CRON_JITTER_MAX_MS = Number.parseInt(
  process.env.AGGREGATE_DAILY_MESSAGES_CRON_JITTER_MAX_MS || "3000",
  10
);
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
async function readNextDayStart(now: Date): Promise<Date | null> {
  const setting = await prisma.systemSetting.findUnique({
    where: { key: LAST_CLOSED_DAY_KEY },
    select: { value: true },
  });
  const parsed = setting ? new Date(setting.value) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) {
    return utcDayStart(parsed);
  }

  const legacy = await prisma.systemSetting.findUnique({
    where: { key: LEGACY_LAST_AGGREGATED_AT_KEY },
    select: { value: true },
  });
  const legacyParsed = legacy ? new Date(legacy.value) : null;
  if (legacyParsed && !Number.isNaN(legacyParsed.getTime()) && legacyParsed <= now) {
    return utcDayStart(legacyParsed);
  }

  return null;
}

/**
 * 以原始訊息表為唯一依據，重建某一完整 UTC 日的聚合。
 * 同一個 transaction 內先 DELETE 該日舊列再 INSERT 重算結果。
 * 呼叫前須已取得該日的 advisory lock；回傳寫入的列數。
 */
async function replaceDay(tx: AggregationTx, dayStart: Date): Promise<number> {
  const dayEnd = addUtcDays(dayStart, 1);
  // 第 4 輪審查 Z：date/timestamp 是不帶時區的 timestamp，用 UTC 字串參數
  // ::timestamp 解析，結果不依賴 session TimeZone，也不依賴 pg adapter
  // 怎麼送 Date 參數的型別。DELETE 靠 date 索引（20261211193000 migration）。
  const dayStartStr = dayStart.toISOString().slice(0, 19).replace("T", " ");
  const dayEndStr = dayEnd.toISOString().slice(0, 19).replace("T", " ");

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

  // QO：DELETE 前依 (viewerId, channelId) 順序鎖列，與 flush upsert
  // 排序上鎖一致，避免遲到批次與整日 DELETE 互等死鎖
  // RI：鎖列與 DELETE 限定鎖到的 viewer（含匿名化者）；鎖後才首次
  // 出現的 viewer 新列不刪，INSERT 快照未含他也不會少算永久
  const lockedViewerIds = lockedRows.map((row) => row.id);
  if (lockedViewerIds.length > 0) {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM viewer_channel_message_daily_aggs
      WHERE date = ${dayStartStr}::timestamp
        AND "viewerId" = ANY(${lockedViewerIds}::text[])
      ORDER BY "viewerId", "channelId"
      FOR UPDATE
    `);
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM viewer_channel_message_daily_aggs
      WHERE date = ${dayStartStr}::timestamp
        AND "viewerId" = ANY(${lockedViewerIds}::text[])
    `);
  }

  const eligibleViewerIds = lockedRows.filter((row) => !row.isAnonymized).map((row) => row.id);
  if (eligibleViewerIds.length === 0) {
    return 0;
  }

  const insertedRows = await tx.$executeRaw(Prisma.sql`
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
    -- 可能暫時少算該筆 flush，靠 RECENT_CLOSED_DAYS_TO_RECHECK 重算補回；
    -- PW 註記：重算窗口天數必須大於 flush 最大重試延遲，不可調成 1。
    ON CONFLICT ("viewerId", "channelId", date) DO UPDATE SET
      "totalMessages" = EXCLUDED."totalMessages",
      "chatMessages" = EXCLUDED."chatMessages",
      subscriptions = EXCLUDED.subscriptions,
      cheers = EXCLUDED.cheers,
      "giftSubs" = EXCLUDED."giftSubs",
      raids = EXCLUDED.raids,
      "totalBits" = EXCLUDED."totalBits",
      "updatedAt" = EXCLUDED."updatedAt"
  `);

  return Number(insertedRows);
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
// 與遲到 flush 新鍵插入的互等），不計入熔斷失敗
async function runDayTransaction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!isTransientDbError(error)) throw error;
    logger.warn("Cron", "每日聚合交易暫時性錯誤，重試一次", error);
    return fn();
  }
}

async function processDay(tx: AggregationTx, dayStart: Date): Promise<number> {
  const insertedRows = await replaceDay(tx, dayStart);
  await tx.systemSetting.upsert({
    where: { key: LAST_CLOSED_DAY_KEY },
    create: { key: LAST_CLOSED_DAY_KEY, value: addUtcDays(dayStart, 1).toISOString() },
    update: { value: addUtcDays(dayStart, 1).toISOString() },
  });
  return insertedRows;
}

/**
 * 執行訊息聚合：以 replace 重算已關閉的完整 UTC 日。
 * 每次處理水印之後尚未處理的日子，並重算最近已關閉的幾天以自我修復遲到訊息；
 * 空白的日子（當天完全沒有訊息）也會推進水印並清掉殘留列。
 */
export async function aggregateDailyMessages(): Promise<void> {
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

  try {
    const now = new Date();
    const lastClosedDayStart = getLastClosedDayStart(now);
    const firstIntactDayStart = getFirstIntactDayStart(now);
    const watermarkDay = await readNextDayStart(now);
    const recheckStart = addUtcDays(lastClosedDayStart, -(RECENT_CLOSED_DAYS_TO_RECHECK - 1));
    let startDay = watermarkDay === null ? recheckStart : watermarkDay;
    if (startDay.getTime() > recheckStart.getTime()) {
      startDay = recheckStart;
    }
    if (startDay.getTime() < firstIntactDayStart.getTime()) {
      startDay = firstIntactDayStart;
    }

    let processedDays = 0;
    let upsertCount = 0;
    let dayCursor = startDay;

    while (
      dayCursor.getTime() <= lastClosedDayStart.getTime() &&
      processedDays < MAX_DAYS_PER_RUN
    ) {
      const dayStart = dayCursor;
      let lockAcquired = false;
      let dayInsertedRows = 0;

      await runDayTransaction(() =>
        prisma.$transaction(async (tx) => {
          lockAcquired = await tryAcquireDayLock(tx, dayStart);
          if (!lockAcquired) {
            return;
          }
          dayInsertedRows = await processDay(tx, dayStart);
        }, AGGREGATE_DAY_TX_OPTIONS)
      );

      if (!lockAcquired) {
        logger.warn(
          "Cron",
          `訊息聚合：${dayStart.toISOString().slice(0, 10)} 已有其他實例在處理，跳過本輪剩下的日子`
        );
        break;
      }

      upsertCount += dayInsertedRows;
      processedDays += 1;
      dayCursor = addUtcDays(dayCursor, 1);
    }

    const duration = Date.now() - startTime;
    if (processedDays === 0) {
      logger.info("Cron", `沒有需要聚合的已關閉日期 (耗時 ${duration}ms)`);
    } else {
      logger.info(
        "Cron",
        `訊息聚合完成: ${processedDays} 天、${upsertCount} 筆記錄已重算 (耗時 ${duration}ms)`
      );
    }
    recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
  } catch (error) {
    logger.error("Cron", "訊息聚合失敗:", error);
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    throw error;
  } finally {
    isAggregating = false;
  }
}

/**
 * 手動重建指定範圍的每日訊息聚合（部署後修復歷史翻倍資料用）。
 * 只接受已關閉的完整 UTC 日，且範圍不得早於原始訊息保留期的第一個完整日
 * （更早的原始訊息已被刪除，重建會把正確數字覆寫成較小的錯誤數字）。
 * 不動水印；與排程執行共用 isAggregating 鎖，不會同時執行。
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
      `手動重建完成: ${processedDays} 天、${insertedRows} 筆記錄已重算 (耗時 ${duration}ms)`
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
    if (CRON_JITTER_MAX_MS > 0) {
      const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
      if (jitterMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
    try {
      await aggregateDailyMessages();
    } catch (error) {
      logger.error("Cron", "訊息聚合任務執行失敗:", error);
    }
  });

  logger.info("Cron", "訊息聚合任務已啟動 (每小時執行)");
  return task;
}
