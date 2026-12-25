import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { importPLimit } from "../utils/esm-import";
import {
  getActiveDaysWindowStarts,
  lifetimeStatsAggregator,
} from "../services/lifetime-stats-aggregator.service";
// ARC-2 例外：摘要刷新實作在 modules/viewer/viewer.service（與 viewer 查詢共用快取），暫留。
// eslint-disable-next-line no-restricted-imports
import { refreshViewerChannelSummaryForViewer } from "../modules/viewer/viewer.service";
import { queueViewerSummaryRefresh } from "./sync-user-follows.job";

// 批次處理大小
const BATCH_SIZE = 50;

// 查詢批次大小（避免一次性 findMany 造成記憶體尖峰）
const TARGET_QUERY_BATCH_SIZE = 2000;
const TARGET_FLUSH_SIZE = 5000;

// 第 6 輪審查 EZ：stale 查詢的載入上限。首次部署/停機/連續逾時後不一致
// 配對可接近全表，無 LIMIT 會整份載入記憶體（heap 上限 460MB）且 stale
// 處理只用 60% 時間預算、載入大多白做。已按 updatedAt ASC 排序，沒輪到
// 的隔天優先，不會 starvation。常數即可：這是記憶體安全閥，不是運維調參。
const STALE_TARGET_LIMIT = 20000;

// P0 Fix: 限制並行度，避免同時發送過多 DB 查詢
const CONCURRENCY_LIMIT = 5;
const MAX_RUNTIME_MS = readEnv("LIFETIME_UPDATE_MAX_RUNTIME_MS");

// P2 Fix: 防止重疊執行（封裝為 object，避免模組級可變原始值）
const lifetimeStatsState = { isRunning: false };

function appendPairTarget(targets: Set<string>, viewerId: string, channelId: string): void {
  targets.add(`${viewerId}|${channelId}`);
}

async function collectTargetsFromDailyStats(
  targets: Set<string>,
  where?: Prisma.ViewerChannelDailyStatWhereInput,
  shouldStop: () => boolean = () => false,
  onFlush?: () => Promise<void>,
  processedPairs: Set<string> = new Set()
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelDailyStat.findMany({
      // 第 6 輪審查 HC：keyset 分頁，游標列被刪不提早結束
      where: { ...where, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      if (!processedPairs.has(`${row.viewerId}|${row.channelId}`)) {
        appendPairTarget(targets, row.viewerId, row.channelId);
      }

      if (onFlush && targets.size >= TARGET_FLUSH_SIZE) {
        await onFlush();
      }
    }

    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }
}

async function collectTargetsFromMessageAgg(
  targets: Set<string>,
  where?: Prisma.ViewerChannelMessageDailyAggWhereInput,
  shouldStop: () => boolean = () => false,
  onFlush?: () => Promise<void>,
  processedPairs: Set<string> = new Set()
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelMessageDailyAgg.findMany({
      where: { ...where, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      if (!processedPairs.has(`${row.viewerId}|${row.channelId}`)) {
        appendPairTarget(targets, row.viewerId, row.channelId);
      }

      if (onFlush && targets.size >= TARGET_FLUSH_SIZE) {
        await onFlush();
      }
    }

    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }
}

/**
 * 第 4 輪審查 AA + 第 5 輪審查 AJ：增量更新只挑 26 小時內有變動的配對，
 * 但 currentStreakDays / activeDaysLast30 / activeDaysLast90 是「相對於現在」
 * 的欄位：viewer 停看之後沒有新資料，這些值永遠不會下降。
 * - streak 將斷：currentStreakDays > 0 且最後活動日（daily_stats ∪ message_daily_aggs
 *   的最大 date）早於昨天 UTC 午夜（或沒有活動）。重算後 streak 歸零就自然離開集合。
 *   第 6 輪審查 DU：以前用 lastWatchedAt 判斷，但 CJ 之後 lastWatchedAt 只計觀看日，
 *   streak 卻是「任何活動日」，純聊天的連續天數會被每天誤判 stale；改用與 aggregator
 *   streak 相同的 active_dates 定義。
 * - activeDays 不一致：直接用與 aggregator 相同定義重算最近 90 天的
 *   cnt30/cnt90，只挑與 lifetime 現值不一致的配對。重算後值相等就離開
 *   集合，不會像加寬邊界窗口那樣同一配對連續 34 天重算；沒處理到的
 *   配對仍不一致、隔天還在集合裡，依 updatedAt 由舊到新處理避免 starvation。
 *   漏跑幾天也自我修復，不需要窗口或 statsComputedAt migration。
 */
async function collectStaleTargets(
  targets: Set<string>,
  shouldStop: () => boolean = () => false
): Promise<void> {
  const now = new Date();
  const todayUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const yesterdayUtcMidnight = new Date(todayUtcMidnight - 24 * 60 * 60 * 1000);

  if (!shouldStop()) {
    // 第 6 輪審查 BU：以前 -30/-90 天配 >= 是 31/91 天；改用與 aggregator 相同的
    // getActiveDaysWindowStarts（-29/-89 天，含今天剛好 30/90 天），定義一致才不會誤判 stale
    const { thirtyDaysAgo, ninetyDaysAgo } = getActiveDaysWindowStarts(now);
    const mismatched = await prisma.$queryRaw<
      Array<{ viewerId: string; channelId: string }>
    >(Prisma.sql`
      WITH active_dates AS (
        SELECT "viewerId", "channelId", date AS d
        FROM viewer_channel_daily_stats
        WHERE date >= ${ninetyDaysAgo}::date
        UNION
        SELECT "viewerId", "channelId", date AS d
        FROM viewer_channel_message_daily_aggs
        WHERE date >= ${ninetyDaysAgo}::date
      ),
      counts AS (
        SELECT
          "viewerId",
          "channelId",
          COUNT(*) FILTER (WHERE d >= ${thirtyDaysAgo}::date) AS cnt30,
          COUNT(*) AS cnt90,
          MAX(d) AS last_d
        FROM active_dates
        GROUP BY "viewerId", "channelId"
      )
      SELECT ls."viewerId" AS "viewerId", ls."channelId" AS "channelId"
      FROM viewer_channel_lifetime_stats ls
      LEFT JOIN counts c
        ON c."viewerId" = ls."viewerId" AND c."channelId" = ls."channelId"
      WHERE COALESCE(c.cnt30, 0) <> ls."activeDaysLast30"
         OR COALESCE(c.cnt90, 0) <> ls."activeDaysLast90"
         -- 第 6 輪審查 DU：streak 將斷 = 最後活動日早於昨天（90 天內無活動時 c 為 NULL）
         OR (
           ls."currentStreakDays" > 0
           AND (c.last_d IS NULL OR c.last_d::date < ${yesterdayUtcMidnight}::date)
         )
      ORDER BY ls."updatedAt" ASC, ls."viewerId" ASC, ls."channelId" ASC
      LIMIT ${STALE_TARGET_LIMIT}
    `);
    if (mismatched.length >= STALE_TARGET_LIMIT) {
      logger.warn(
        "CronJob",
        `Lifetime Stats stale 配對達上限 ${STALE_TARGET_LIMIT}，可能還有剩餘，隔天依 updatedAt 優先處理`
      );
    }
    for (const row of mismatched) {
      appendPairTarget(targets, row.viewerId, row.channelId);
    }
  }
}

export const updateLifetimeStatsJob = (): ScheduledTask => {
  // 每天凌晨 2 點執行
  return cron.schedule("0 2 * * *", async () => {
    await runLifetimeStatsUpdate();
  });
};

export const runLifetimeStatsUpdate = async (fullUpdate = false) => {
  if (lifetimeStatsState.isRunning) {
    logger.warn("CronJob", "Lifetime Stats 更新正在執行中，跳過...");
    return;
  }

  lifetimeStatsState.isRunning = true;
  logger.info("CronJob", `開始執行 Lifetime Stats 更新 (完整更新: ${fullUpdate})...`);
  const startTime = Date.now();
  const shouldStop = () => Date.now() - startTime > MAX_RUNTIME_MS;
  let timedOut = false;

  try {
    const targets = new Set<string>();
    const affectedChannels = new Set<string>();
    const affectedViewers = new Set<string>();

    // 批次並行處理 Stats（修復 N+1 問題）
    // P0 Fix: 使用 p-limit 限制並行度
    const { default: pLimit } = await importPLimit();
    const limit = pLimit(CONCURRENCY_LIMIT);
    let processed = 0;

    const processTargets = async (
      targetSet: Set<string>,
      totalHint?: number,
      stopCheck: () => boolean = shouldStop
    ): Promise<void> => {
      const targetArray = Array.from(targetSet);
      if (targetArray.length === 0) {
        return;
      }

      for (let i = 0; i < targetArray.length; i += BATCH_SIZE) {
        if (stopCheck()) {
          timedOut = true;
          logger.warn(
            "CronJob",
            `Lifetime Stats 更新達到執行時間上限，已處理 ${processed}/${totalHint ?? processed + (targetArray.length - i)}`
          );
          break;
        }

        const batch = targetArray.slice(i, i + BATCH_SIZE);

        // 第 4 輪審查 AA：allSettled——一個配對失敗不要中止整個 job
        // （目標含 stale 配對後變多，影響範圍更大），記錄失敗筆數即可。
        const results = await Promise.allSettled(
          batch.map((target) =>
            limit(async () => {
              const [viewerId, channelId] = target.split("|");
              await lifetimeStatsAggregator.aggregateStats(viewerId, channelId, {
                preventDecreases: !fullUpdate,
              });
              affectedChannels.add(channelId);
              affectedViewers.add(viewerId);
            })
          )
        );
        const failedCount = results.filter((r) => r.status === "rejected").length;
        if (failedCount > 0) {
          logger.warn(
            "CronJob",
            `Lifetime Stats 本批 ${failedCount}/${batch.length} 組配對更新失敗，繼續處理其餘配對`
          );
        }

        processed += batch.length;
        if (processed % 100 === 0 || i + BATCH_SIZE >= targetArray.length) {
          logger.info(
            "CronJob",
            `已處理 ${processed}${totalHint ? `/${totalHint}` : ""} 組配對...`
          );
        }

        // P0 Fix: 批次間延遲，讓系統喘息
        if (i + BATCH_SIZE < targetArray.length) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    };

    const processedPairs = new Set<string>();
    const flushTargets = async (totalHint?: number): Promise<void> => {
      if (targets.size === 0 || shouldStop()) {
        return;
      }
      // 第 6 輪審查 DO：collector 持有的是同一個 targets 參照，換新 Set 會讓
      // collector 之後繼續寫進已被取走的舊 Set，第一次 flush 之後的配對全被丟掉；
      // 改為複製後清空同一個 Set。
      const toProcess = new Set(targets);
      targets.clear();
      for (const t of toProcess) processedPairs.add(t);
      await processTargets(toProcess, totalHint);
    };

    if (fullUpdate) {
      // 全量更新：分段收集與分段處理，避免 targets 無上限累積
      await collectTargetsFromDailyStats(
        targets,
        undefined,
        shouldStop,
        () => flushTargets(),
        processedPairs
      );
      await collectTargetsFromMessageAgg(
        targets,
        undefined,
        shouldStop,
        () => flushTargets(),
        processedPairs
      );
      await flushTargets();
    } else {
      // 增量更新：找出過去 26 小時有變動的 (多留一點緩衝)
      const checkTime = new Date(Date.now() - 26 * 60 * 60 * 1000);

      await Promise.all([
        collectTargetsFromDailyStats(targets, { updatedAt: { gte: checkTime } }, shouldStop),
        collectTargetsFromMessageAgg(targets, { updatedAt: { gte: checkTime } }, shouldStop),
      ]);

      logger.info("CronJob", `找到 ${targets.size} 組觀眾-頻道配對需要更新`);
      await processTargets(targets, targets.size);

      // 第 4 輪審查 AA/AF + 第 5 輪 AJ：stale 配對（streak/activeDays
      // 隨時間下降）在 changed 配對之後處理，但只用總時間上限的 60%：
      // 排名與摘要刷新共用同一個 shouldStop，stale 把時間吃完會害
      // changed 配對的排名/摘要也被截斷。stale 沒處理完的部分值仍
      // 不一致，隔天還會被選中（updatedAt 舊的優先），不會遺失。
      const staleShouldStop = () => Date.now() - startTime > MAX_RUNTIME_MS * 0.6;
      const staleTargets = new Set<string>();
      await collectStaleTargets(staleTargets, staleShouldStop);
      for (const target of targets) {
        staleTargets.delete(target);
      }
      if (staleTargets.size > 0) {
        logger.info("CronJob", `找到 ${staleTargets.size} 組 stale 配對需要更新`);
        await processTargets(staleTargets, staleTargets.size, staleShouldStop);
      }
    }

    // 批次更新受影響頻道的 Ranking
    // P0 Fix: 使用 p-limit 限制並行度
    logger.info("CronJob", `正在更新 ${affectedChannels.size} 個頻道的排名...`);
    const channelArray = Array.from(affectedChannels);

    for (let i = 0; i < channelArray.length; i += BATCH_SIZE) {
      if (shouldStop()) {
        timedOut = true;
        logger.warn("CronJob", `Ranking 更新達到執行時間上限，已處理 ${i}/${channelArray.length}`);
        break;
      }

      const batch = channelArray.slice(i, i + BATCH_SIZE);
      // 第 6 輪審查 CK：allSettled——單一頻道排名失敗不可跳過後續排名與摘要刷新
      const rankingResults = await Promise.allSettled(
        batch.map((channelId) =>
          limit(() => lifetimeStatsAggregator.updatePercentileRankings(channelId))
        )
      );
      const rankingFailed = rankingResults.filter((r) => r.status === "rejected").length;
      if (rankingFailed > 0) {
        logger.warn(
          "CronJob",
          `Ranking 本批 ${rankingFailed}/${batch.length} 個頻道更新失敗，繼續處理其餘頻道`
        );
      }

      // P0 Fix: 批次間延遲
      if (i + BATCH_SIZE < channelArray.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    // 刷新受影響觀眾的摘要表（viewer_channel_summary）
    const viewerArray = Array.from(affectedViewers);
    logger.info("CronJob", `正在刷新 ${viewerArray.length} 位觀眾的頻道摘要...`);

    for (let i = 0; i < viewerArray.length; i += BATCH_SIZE) {
      if (shouldStop()) {
        timedOut = true;
        logger.warn("CronJob", `摘要刷新達到執行時間上限，已處理 ${i}/${viewerArray.length}`);
        break;
      }

      const batch = viewerArray.slice(i, i + BATCH_SIZE);
      // 第 6 輪審查 CK：allSettled，失敗的觀眾交給 follow-sync 的 pending 佇列重試
      const summaryResults = await Promise.allSettled(
        batch.map((viewerId) => limit(() => refreshViewerChannelSummaryForViewer(viewerId)))
      );
      let summaryFailed = 0;
      summaryResults.forEach((r, idx) => {
        if (r.status === "rejected") {
          summaryFailed += 1;
          queueViewerSummaryRefresh(batch[idx]);
        }
      });
      if (summaryFailed > 0) {
        logger.warn(
          "CronJob",
          `摘要刷新本批 ${summaryFailed}/${batch.length} 位觀眾失敗，已排入重試佇列`
        );
      }

      if (i + BATCH_SIZE < viewerArray.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    const duration = Date.now() - startTime;
    if (timedOut) {
      logger.warn("CronJob", `Lifetime Stats 部分完成（超時中止），耗時 ${duration}ms`);
    } else {
      logger.info("CronJob", `Lifetime Stats 更新完成，耗時 ${duration}ms`);
    }
  } catch (error) {
    logger.error("CronJob", "Lifetime Stats 更新失敗:", error);
  } finally {
    lifetimeStatsState.isRunning = false;
  }
};
