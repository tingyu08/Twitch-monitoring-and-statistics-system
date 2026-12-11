import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { importPLimit } from "../utils/esm-import";
import { lifetimeStatsAggregator } from "../services/lifetime-stats-aggregator.service";
import { refreshViewerChannelSummaryForViewer } from "../modules/viewer/viewer.service";

// 批次處理大小
const BATCH_SIZE = 50;

// 查詢批次大小（避免一次性 findMany 造成記憶體尖峰）
const TARGET_QUERY_BATCH_SIZE = 2000;
const TARGET_FLUSH_SIZE = 5000;

// P0 Fix: 限制並行度，避免同時發送過多 DB 查詢
const CONCURRENCY_LIMIT = 5;
const MAX_RUNTIME_MS = Number(process.env.LIFETIME_UPDATE_MAX_RUNTIME_MS || 20 * 60 * 1000);

// P2 Fix: 防止重疊執行（封裝為 object，避免模組級可變原始值）
const lifetimeStatsState = { isRunning: false };

function appendPairTarget(targets: Set<string>, viewerId: string, channelId: string): void {
  targets.add(`${viewerId}|${channelId}`);
}

async function collectTargetsFromDailyStats(
  targets: Set<string>,
  where?: Prisma.ViewerChannelDailyStatWhereInput,
  shouldStop: () => boolean = () => false,
  onFlush?: () => Promise<void>
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelDailyStat.findMany({
      where,
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
      ...(cursorId
        ? {
            cursor: { id: cursorId },
            skip: 1,
          }
        : {}),
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      appendPairTarget(targets, row.viewerId, row.channelId);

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
  onFlush?: () => Promise<void>
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelMessageDailyAgg.findMany({
      where,
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
      ...(cursorId
        ? {
            cursor: { id: cursorId },
            skip: 1,
          }
        : {}),
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      appendPairTarget(targets, row.viewerId, row.channelId);

      if (onFlush && targets.size >= TARGET_FLUSH_SIZE) {
        await onFlush();
      }
    }

    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }
}

/**
 * 第 4 輪審查 AA：增量更新只挑 26 小時內有變動的配對，但
 * currentStreakDays / activeDaysLast30 / activeDaysLast90 是「相對於現在」
 * 的欄位：viewer 停看之後沒有新資料，這些值永遠不會下降。
 * 精準挑出「今天會變」的配對（不要用 activeDaysLast90 > 0，那幾乎是
 * 90 天內出現過的全部配對，每天全量重算會撞 MAX_RUNTIME_MS）：
 * - streak 將斷：currentStreakDays > 0 且 lastWatchedAt 早於昨天 UTC 午夜
 *   （或為 null）。active_dates 含訊息日、最後活躍日 >= lastWatchedAt，
 *   所以這是安全超集合；重算後 streak 歸零就自然離開集合。
 * - 30/90 天計數將減少：只有在 today-30 / today-90 附近有紀錄的配對
 *   計數才會下降。窗口加寬到 today-45..today-29 與 today-105..today-89
 *   （第 4 輪審查 AE）：job 漏跑/超時約兩週內都能補回，重算是冪等的；
 *   超過兩週的極端情況手動跑一次 fullUpdate 補。date 查詢靠
 *   20261211193000 migration 的 date 索引。
 */
async function collectStaleTargets(
  targets: Set<string>,
  shouldStop: () => boolean = () => false
): Promise<void> {
  const now = new Date();
  const todayUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const yesterdayUtcMidnight = new Date(todayUtcMidnight - 24 * 60 * 60 * 1000);

  let cursorId: string | undefined;
  while (!shouldStop()) {
    const rows = await prisma.viewerChannelLifetimeStats.findMany({
      where: {
        currentStreakDays: { gt: 0 },
        OR: [{ lastWatchedAt: null }, { lastWatchedAt: { lt: yesterdayUtcMidnight } }],
      },
      select: { id: true, viewerId: true, channelId: true },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      appendPairTarget(targets, row.viewerId, row.channelId);
    }
    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const boundaryRanges = [
    { gte: new Date(todayUtcMidnight - 45 * dayMs), lte: new Date(todayUtcMidnight - 29 * dayMs) },
    { gte: new Date(todayUtcMidnight - 105 * dayMs), lte: new Date(todayUtcMidnight - 89 * dayMs) },
  ];
  // 第 4 輪審查 AF：groupBy 直接拿去重後的配對，不要逐列分頁掃 17 天的
  // 原始列（每天都來的觀眾單表就有 17 列，游標分頁還可能每頁重排序）。
  if (!shouldStop()) {
    const grouped = await Promise.all(
      boundaryRanges.flatMap((range) => [
        prisma.viewerChannelDailyStat.groupBy({
          by: ["viewerId", "channelId"],
          where: { date: range },
        }),
        prisma.viewerChannelMessageDailyAgg.groupBy({
          by: ["viewerId", "channelId"],
          where: { date: range },
        }),
      ])
    );
    for (const rows of grouped) {
      for (const row of rows) {
        appendPairTarget(targets, row.viewerId, row.channelId);
      }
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
    let targets = new Set<string>();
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
          logger.info("CronJob", `已處理 ${processed}${totalHint ? `/${totalHint}` : ""} 組配對...`);
        }

        // P0 Fix: 批次間延遲，讓系統喘息
        if (i + BATCH_SIZE < targetArray.length) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    };

    const flushTargets = async (totalHint?: number): Promise<void> => {
      if (targets.size === 0 || shouldStop()) {
        return;
      }
      const toProcess = targets;
      targets = new Set<string>();
      await processTargets(toProcess, totalHint);
    };

    if (fullUpdate) {
      // 全量更新：分段收集與分段處理，避免 targets 無上限累積
      await collectTargetsFromDailyStats(targets, undefined, shouldStop, () => flushTargets());
      await collectTargetsFromMessageAgg(targets, undefined, shouldStop, () => flushTargets());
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

      // 第 4 輪審查 AA/AF：stale 配對（streak/activeDays 隨時間下降）在
      // changed 配對之後處理，但只用總時間上限的 60%：排名與摘要刷新
      // 共用同一個 shouldStop，stale 把時間吃完會害 changed 配對的
      // 排名/摘要也被截斷。stale 沒處理完的部分靠加寬窗口隔天補。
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
      await Promise.all(
        batch.map((channelId) =>
          limit(() => lifetimeStatsAggregator.updatePercentileRankings(channelId))
        )
      );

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
      await Promise.all(batch.map((viewerId) => limit(() => refreshViewerChannelSummaryForViewer(viewerId))));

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
