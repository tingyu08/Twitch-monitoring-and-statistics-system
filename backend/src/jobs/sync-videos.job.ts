import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { readEnv } from "../config/env-schema";
import { twurpleVideoService } from "../services/twitch-video.service";
import { logger } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { MEMORY_THRESHOLDS } from "../utils/memory-thresholds";
import { resolveHeapThresholdsMB } from "../utils/memory-monitor";
import { retryDatabaseOperation } from "../utils/db-retry";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";
import { AccountType } from "../types/db-values";

/**
 * Sync Videos & Clips Job (記憶體優化版)
 * 頻率: 每 6 小時一次 ('0 0 *\/6 * * *')
 */

const BATCH_SIZE = 20;
const BATCH_DELAY_MS = 1500;
const STREAMER_DELAY_MS = 300;
const JOB_TIMEOUT_MS = 90 * 60 * 1000;
/**
 * 未明確設定 MEMORY_MAX_MB 時，與 memoryMonitor 共用 heap_size_limit
 * 比例的 warning 門檻（預設 80%）；固定 MB 門檻在 heap 上限不同時會失準。
 */
export function resolveSyncVideosMaxMemoryMB(): number {
  return readEnv("MEMORY_MAX_MB") !== undefined
    ? MEMORY_THRESHOLDS.MAX_MB
    : resolveHeapThresholdsMB().warningMB;
}
const MAX_MEMORY_MB = resolveSyncVideosMaxMemoryMB();
const ENTITY_QUERY_BATCH_SIZE = 200;
const CRON_JITTER_MAX_MS = Number.parseInt(
  process.env.SYNC_VIDEOS_CRON_JITTER_MAX_MS || "8000",
  10
);
const JOB_CIRCUIT_BREAKER_NAME = "sync-videos";
let isRunning = false;

type StreamerSyncTarget = {
  id: string;
  twitchUserId: string;
  displayName: string;
};

type FollowedChannelSyncTarget = {
  id: string;
  twitchChannelId: string;
  channelName: string;
};

async function loadStreamerBatch(cursorId?: string): Promise<StreamerSyncTarget[]> {
  return retryDatabaseOperation(() =>
    prisma.streamer.findMany({
      where: {
        twitchUserId: { not: "" },
        twitchTokens: {
          some: {
            ownerType: AccountType.STREAMER,
          },
        },
        ...(cursorId ? { id: { gt: cursorId } } : {}),
      },
      select: {
        id: true,
        twitchUserId: true,
        displayName: true,
      },
      orderBy: { id: "asc" },
      take: ENTITY_QUERY_BATCH_SIZE,
    })
  );
}

async function loadFollowedChannelBatch(cursorId?: string): Promise<FollowedChannelSyncTarget[]> {
  return retryDatabaseOperation(() =>
    prisma.channel.findMany({
      where: {
        twitchChannelId: { not: "" },
        userFollows: { some: {} },
        ...(cursorId ? { id: { gt: cursorId } } : {}),
      },
      select: {
        id: true,
        twitchChannelId: true,
        channelName: true,
      },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
    })
  );
}

async function shouldSkipBatch(maxMemoryMB: number, context: string): Promise<boolean> {
  const memUsage = process.memoryUsage();
  const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);

  if (heapUsedMB <= maxMemoryMB) {
    return false;
  }

  logger.warn(
    "Jobs",
    `⚠️ ${context} 記憶體使用超過警戒線 (${heapUsedMB}MB > ${maxMemoryMB}MB)，嘗試釋放後再繼續`
  );

  if (global.gc) {
    global.gc();
  }

  await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));

  const retryUsage = process.memoryUsage();
  const retryHeapMB = Math.round(retryUsage.heapUsed / 1024 / 1024);

  if (retryHeapMB > maxMemoryMB) {
    logger.warn("Jobs", `⚠️ ${context} 記憶體仍偏高 (${retryHeapMB}MB)，跳過此批次`);
    return true;
  }

  return false;
}

export function startSyncVideosJob(): ScheduledTask {
  return cron.schedule("0 0 */6 * * *", async () => {
    if (isRunning) {
      logger.warn("Jobs", "Sync Videos Job 正在執行中，跳過此次排程");
      return;
    }

    isRunning = true;

    if (CRON_JITTER_MAX_MS > 0) {
      const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
      if (jitterMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
    logger.info("Jobs", "開始執行 Sync Videos Job (記憶體優化版)...");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("Jobs", "Sync Videos Job 暫停中（circuit breaker），跳過本輪");
      isRunning = false;
      return;
    }

    const startTime = Date.now();
    let totalProcessed = 0;
    let totalFailed = 0;
    let totalSkipped = 0;
    let viewerChannelsSynced = 0;
    let viewerChannelsFailed = 0;
    let viewerChannelsSkipped = 0;
    let lastError: unknown;
    let timeoutTriggered = false;
    const timeoutHandle = setTimeout(() => {
      timeoutTriggered = true;
    }, JOB_TIMEOUT_MS);

    try {
      let streamerCursorId: string | undefined;
      let streamerBatchNum = 0;

      while (true) {
        if (timeoutTriggered) {
          logger.warn("Jobs", "Sync Videos Job 已達超時上限，提前結束");
          break;
        }

        const streamerChunk = await loadStreamerBatch(streamerCursorId);
        if (streamerChunk.length === 0) {
          break;
        }

        streamerCursorId = streamerChunk[streamerChunk.length - 1]?.id;

        for (let i = 0; i < streamerChunk.length; i += BATCH_SIZE) {
          if (timeoutTriggered) {
            break;
          }

          const batch = streamerChunk.slice(i, i + BATCH_SIZE);
          streamerBatchNum += 1;
          logger.info("Jobs", `處理第 ${streamerBatchNum} 批 (${batch.length} 個實況主)...`);

          if (await shouldSkipBatch(MAX_MEMORY_MB, "實況主同步")) {
            totalSkipped += batch.length;
            continue;
          }

          for (const streamer of batch) {
            if (timeoutTriggered) {
              break;
            }

            if (!streamer.twitchUserId) {
              totalSkipped++;
              continue;
            }

            // VU（ERR-2）：影片與剪輯各自 try——影片失敗不該跳過剪輯
            // （rethrow 前是兩者都跑）；任一失敗該實況主計 failed，
            // 不再混進 totalSkipped。延遲移到 try 外，失敗時也要等，
            // 不對故障中的 API 連打。
            let streamerOk = true;
            logger.debug("Jobs", `同步: ${streamer.displayName}`);
            try {
              await twurpleVideoService.syncVideos(streamer.twitchUserId, streamer.id);
            } catch (error) {
              streamerOk = false;
              lastError = error;
              // displayName 屬一般登入使用者，error log 改記 hashLogId。
              logger.error("Jobs", `同步影片失敗 (streamer=${hashLogId(streamer.id)}):`, error);
            }
            try {
              await twurpleVideoService.syncClips(streamer.twitchUserId, streamer.id);
            } catch (error) {
              streamerOk = false;
              lastError = error;
              logger.error("Jobs", `同步剪輯失敗 (streamer=${hashLogId(streamer.id)}):`, error);
            }
            if (streamerOk) {
              totalProcessed++;
            } else {
              totalFailed++;
            }
            await new Promise((resolve) => setTimeout(resolve, STREAMER_DELAY_MS));
          }

          if (i + BATCH_SIZE < streamerChunk.length) {
            logger.debug("Jobs", `批次完成，休息 ${BATCH_DELAY_MS}ms 讓系統喘息...`);
            await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
            // 不再每批無條件 global.gc（full GC 會卡住 event loop）；
            // 下一批開頭的 shouldSkipBatch 只在 heap 超過門檻時才觸發 GC。
          }
        }

        if (streamerChunk.length < ENTITY_QUERY_BATCH_SIZE) {
          break;
        }
      }

      logger.info("Jobs", "開始同步觀眾追蹤名單影片和剪輯...");

      let followedChannelCursorId: string | undefined;
      let followedBatchNum = 0;

      while (true) {
        if (timeoutTriggered) {
          logger.warn("Jobs", "Sync Videos Job 已達超時上限，提前結束觀眾內容同步");
          break;
        }

        const batch = await loadFollowedChannelBatch(followedChannelCursorId);
        if (batch.length === 0) {
          break;
        }

        followedBatchNum += 1;
        followedChannelCursorId = batch[batch.length - 1]?.id;

        logger.info(
          "Jobs",
          `[觀眾內容] 處理第 ${followedBatchNum} 批 (${batch.length} 個 Channel)...`
        );

        if (await shouldSkipBatch(MAX_MEMORY_MB, "觀眾內容同步")) {
          // VU（ERR-2）：跳過也要計數，整輪全跳過不可顯示完成/成功
          viewerChannelsSkipped += batch.length;
          if (batch.length < BATCH_SIZE) {
            break;
          }
          continue;
        }

        for (const channel of batch) {
          if (timeoutTriggered) {
            break;
          }

          if (!channel.twitchChannelId) {
            continue;
          }

          // VU（ERR-2）：同實況主迴圈，影片/剪輯各自 try、失敗計
          // failed、延遲移出 try。以前 syncViewer* 吞錯，這裡永遠計成功。
          let channelOk = true;
          try {
            await twurpleVideoService.syncViewerVideos(channel.id, channel.twitchChannelId);
          } catch (error) {
            channelOk = false;
            lastError = error;
            logger.error("Jobs", `同步觀眾影片失敗 (${channel.channelName}):`, error);
          }
          try {
            await twurpleVideoService.syncViewerClips(channel.id, channel.twitchChannelId);
          } catch (error) {
            channelOk = false;
            lastError = error;
            logger.error("Jobs", `同步觀眾剪輯失敗 (${channel.channelName}):`, error);
          }
          if (channelOk) {
            viewerChannelsSynced++;
          } else {
            viewerChannelsFailed++;
          }
          await new Promise((resolve) => setTimeout(resolve, STREAMER_DELAY_MS));
        }

        if (batch.length === BATCH_SIZE) {
          logger.debug("Jobs", `[觀眾內容] 批次完成，休息 ${BATCH_DELAY_MS}ms...`);
          await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
          // 同上，GC 只交給 shouldSkipBatch 在超門檻時觸發。
        }

        if (batch.length < BATCH_SIZE) {
          break;
        }
      }

      const duration = Math.round((Date.now() - startTime) / 1000);
      const finalMemMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

      const failedTotal = totalFailed + viewerChannelsFailed;
      const skippedTotal = totalSkipped + viewerChannelsSkipped;
      const summary =
        `Sync Videos Job 完成: 實況主 ${totalProcessed}, 失敗 ${totalFailed}, 跳過 ${totalSkipped}, ` +
        `觀眾 Channel ${viewerChannelsSynced}, 失敗 ${viewerChannelsFailed}, ` +
        `跳過 ${viewerChannelsSkipped}, 耗時 ${duration}s, 記憶體 ${finalMemMB}MB` +
        (timeoutTriggered ? "（逾時提前結束）" : "");
      if (failedTotal > 0 || skippedTotal > 0 || timeoutTriggered) {
        logger.warn("Jobs", summary);
      } else {
        logger.info("Jobs", summary);
      }
      // VU（ERR-2）：業務成敗記 job-status 供 health detailed 顯示；
      // 熔斷器只代表 transient DB 連線（recordJobFailure 內部過濾），
      // 呼叫方式維持不變，不拿業務失敗去餵它。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: totalProcessed + viewerChannelsSynced,
        failed: failedTotal,
        skipped: skippedTotal,
        incomplete: timeoutTriggered,
        error: lastError,
      });
      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
    } catch (error) {
      logger.error("Jobs", "Sync Videos Job 執行失敗", error);
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: totalProcessed + viewerChannelsSynced,
        // 外層失敗本身算一筆；已有成功項目時整輪判 partial，全無成功判 failure
        failed: totalFailed + viewerChannelsFailed + 1,
        skipped: totalSkipped + viewerChannelsSkipped,
        incomplete: timeoutTriggered,
        error,
      });
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    } finally {
      clearTimeout(timeoutHandle);
      isRunning = false;
    }
  });
}
