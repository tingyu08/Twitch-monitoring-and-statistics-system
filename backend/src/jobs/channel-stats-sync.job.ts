/**
 * Channel Stats Sync Job
 * 定時從 Twitch API 同步頻道統計數據
 *
 * Story 3.3: 定時資料抓取與 EventSub 整合
 */

import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { unifiedTwitchService } from "../services/unified-twitch.service";
import { chatListenerManager } from "../services/chat-listener-manager";
import { logger } from "../utils/logger";
import { awaitCronJitter, stopCronTask } from "../utils/cron-task";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { CacheTags, WriteGuardKeys } from "../constants";
import { cacheManager } from "../utils/cache-manager";
import { ANONYMIZED_USER_ID_PREFIX } from "../utils/viewer-eligibility";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { armJobStuckWatchdog, HOURLY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";

// P1 Fix: 每小時第 10 分鐘執行（錯開 syncUserFollowsJob 的整點執行）
const CHANNEL_STATS_CRON = readEnv("CHANNEL_STATS_CRON") ?? "35 * * * *";

// P0 Fix: 加入批次處理配置
const BATCH_SIZE = 20;
const BATCH_DELAY_MS = 500; // 每批次間隔 500ms
const CRON_JITTER_MAX_MS = readEnv("CHANNEL_STATS_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "channel-stats-sync";

export interface ChannelStatsSyncResult {
  synced: number;
  failed: number;
  /** VU（ERR-2）：Twitch 查無此帳號（已刪除/封禁）；不算成功也不算失敗。 */
  notFound: number;
}

export class ChannelStatsSyncJob {
  private isRunning = false;

  /**
   * 啟動排程任務
   */
  private scheduledTask: ScheduledTask | null = null;

  /** 第 4 輪審查 AB：停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    stopCronTask(this.scheduledTask);
    this.scheduledTask = null;
  }

  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info("ChannelStatsSync", `頻道統計同步任務已排程：${CHANNEL_STATS_CRON}`);

    this.scheduledTask = cron.schedule(CHANNEL_STATS_CRON, async () => {
      await awaitCronJitter(CRON_JITTER_MAX_MS);
      await this.execute();
    });
    return this.scheduledTask;
  }

  /**
   * 執行頻道統計同步
   */
  async execute(): Promise<ChannelStatsSyncResult> {
    // ADP（rescore-2 #10）：批次 job 走 job 連線池
    if (!isBackgroundDbContext()) {
      return runWithBackgroundDb(() => this.execute());
    }
    if (this.isRunning) {
      logger.warn("ChannelStatsSync", "頻道統計同步任務已在執行中，略過本次觸發");
      return { synced: 0, failed: 0, notFound: 0 };
    }

    this.isRunning = true;
    logger.info("ChannelStatsSync", "開始執行頻道統計同步");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("ChannelStatsSync", "頻道統計同步任務暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
      return { synced: 0, failed: 0, notFound: 0 };
    }

    const result: ChannelStatsSyncResult = {
      synced: 0,
      failed: 0,
      notFound: 0,
    };
    let lastError: unknown;
    // YY：卡住看門狗（熔斷略過路徑在上方已 return、不啟動）
    let stage = "讀取頻道清單";
    const disarmWatchdog = armJobStuckWatchdog(
      JOB_CIRCUIT_BREAKER_NAME,
      HOURLY_JOB_STUCK_MS,
      () => stage
    );

    try {
      // Get all channels（YY：唯讀查詢加逾時讓該輪自己結束）
      const channels = await withTimeout(
        prisma.channel.findMany({
          where: { isMonitored: true },
          select: {
            id: true,
            channelName: true,
            twitchChannelId: true,
            streamer: {
              select: { id: true, displayName: true, avatarUrl: true, twitchUserId: true },
            },
          },
        }),
        API_TIMEOUT_MS.LONG,
        "channel-stats channel list query timed out"
      );

      if (channels.length === 0) {
        logger.info("ChannelStatsSync", "目前沒有需要同步的頻道");
        // VU（ERR-2）：空清單也要記錄，否則 health 一直顯示上次的失敗
        recordJobRun(JOB_CIRCUIT_BREAKER_NAME, { succeeded: 0, failed: 0 });
        return result;
      }

      stage = "批次同步頻道統計";
      // P0 Fix: 使用批次處理同步頻道統計
      for (let i = 0; i < channels.length; i += BATCH_SIZE) {
        const batch = channels.slice(i, i + BATCH_SIZE);
        // VU（ERR-2）：每批獨立 try/catch。getChannelInfoByIds 現在會在
        // Twitch API 故障時 throw（helix 嚴格版）；一批失敗整批計 failed
        // 並繼續下一批，不中止整輪、也不跳過只依賴 DB 的 updateDailyStats。
        let channelInfoByTwitchId: Awaited<
          ReturnType<typeof unifiedTwitchService.getChannelInfoByIds>
        >;
        try {
          channelInfoByTwitchId = await unifiedTwitchService.getChannelInfoByIds(
            batch.map((channel) => channel.twitchChannelId)
          );
        } catch (error) {
          lastError = error;
          logger.error(
            "ChannelStatsSync",
            `批次取得頻道資訊失敗（${batch.length} 個頻道計入失敗）`,
            error
          );
          result.failed += batch.length;
          if (i + BATCH_SIZE < channels.length) {
            await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
          }
          continue;
        }

        const batchResults = await Promise.all(
          batch.map(async (channel) => {
            try {
              const outcome = await this.syncChannelStats(
                channel,
                channelInfoByTwitchId.get(channel.twitchChannelId) || null
              );
              return { outcome };
            } catch (error) {
              lastError = error;
              logger.error("ChannelStatsSync", `同步頻道失敗：${channel.channelName}`, error);
              return { outcome: "failed" as const };
            }
          })
        );

        result.synced += batchResults.filter((r) => r.outcome === "synced").length;
        result.notFound += batchResults.filter((r) => r.outcome === "notFound").length;
        result.failed += batchResults.filter((r) => r.outcome === "failed").length;

        // P0 Fix: 批次間延遲，避免壓垮資料庫和 API
        if (i + BATCH_SIZE < channels.length) {
          await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
        }
      }

      // AEQ（#57）：channel_daily_stats 為只寫不讀彙總，已停寫（表與
      // schema @@ignore 先保留，刪表待下一批部署，見 migrations README）。

      // 優化日誌：避免 "failed" 關鍵字導致日誌顯示為紅色
      const summary =
        result.failed > 0
          ? `頻道統計同步完成：成功 ${result.synced} 個、失敗 ${result.failed} 個、查無 ${result.notFound} 個`
          : `頻道統計同步完成：成功 ${result.synced} 個、查無 ${result.notFound} 個`;

      if (result.failed > 0) {
        logger.warn("ChannelStatsSync", summary);
      } else {
        logger.info("ChannelStatsSync", summary);
      }

      // VU（ERR-2）：業務成敗記 job-status；熔斷器只代表 transient DB
      // 連線，呼叫方式維持不變。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.synced,
        failed: result.failed,
        notFound: result.notFound,
        error: lastError,
      });
      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);

      return result;
    } catch (error) {
      logger.error("ChannelStatsSync", "頻道統計同步任務執行失敗", error);
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.synced,
        failed: result.failed + 1,
        notFound: result.notFound,
        error,
      });
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
      throw error;
    } finally {
      disarmWatchdog();
      this.isRunning = false;
    }
  }

  /**
   * 同步單一頻道的統計
   * P0 Fix: 加入 activeSessionMap 參數，避免 N+1 查詢
   */
  private async syncChannelStats(
    channel: {
      id: string;
      channelName: string;
      twitchChannelId: string;
      streamer?: {
        id: string;
        displayName: string;
        avatarUrl: string | null;
        twitchUserId: string;
      } | null;
    },
    channelInfo: {
      login: string;
      displayName?: string;
      avatarUrl?: string;
      isLive: boolean;
      streamTitle?: string;
      currentGame?: string;
    } | null
  ): Promise<"synced" | "notFound"> {
    if (!channelInfo) {
      // VU（ERR-2）：API 故障已在批次層 throw 計 failed；走到這裡的
      // null 是帳號不存在（刪除/封禁）。不算 synced（以前假成功），
      // 也不算 failed（否則被 ban 的頻道讓 health 永遠黃燈），另列 notFound。
      logger.warn(
        "ChannelStatsSync",
        `無法取得頻道資訊：ID=${channel.twitchChannelId}（${channel.channelName}）`
      );
      return "notFound";
    }

    // 如果頻道名稱有變更，更新資料庫
    if (channelInfo.login !== channel.channelName) {
      logger.info(
        "ChannelStatsSync",
        `頻道名稱已更新：${channel.channelName} -> ${channelInfo.login}`
      );
      await runWithWriteGuard(WriteGuardKeys.CHANNEL_STATS_RENAME, () =>
        prisma.channel.update({
          where: { id: channel.id },
          data: { channelName: channelInfo.login },
        })
      );
      // 第 6 輪審查 VC：只改 login、顯示名稱/頭像未變時，下方 streamer
      // 更新分支不會清快取，清單/詳細頁會繼續給舊帳號名（立即觀看連舊址）。
      await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS).catch((): undefined => undefined);
      await cacheManager.invalidateTag(`channel:${channel.id}`).catch((): undefined => undefined);
      // 第 6 輪審查 CK：監聽表以名稱為鍵，舊名稱不再出現在監控名單中，
      // 不會被 auto-join 對帳停掉；直播中的項目也不會被驅逐，會永遠占名額。
      // 改名後主動釋放舊名稱，新名稱由下一輪 auto-join 加入。失敗不影響改名。
      try {
        await chatListenerManager.stopListening(channel.channelName);
      } catch (error) {
        logger.warn("ChannelStatsSync", `釋放舊名稱聊天監聽失敗：${channel.channelName}`, error);
      }
    }

    // TH：外部實況主改名/換頭像同步到 streamers，否則讀取端優先舊值永不更新
    const streamer = channel.streamer;
    if (
      streamer &&
      !streamer.twitchUserId.startsWith(ANONYMIZED_USER_ID_PREFIX) &&
      channelInfo.displayName &&
      (streamer.displayName !== channelInfo.displayName ||
        (channelInfo.avatarUrl && streamer.avatarUrl !== channelInfo.avatarUrl))
    ) {
      const updated = await prisma.streamer.updateMany({
        where: { id: streamer.id, twitchUserId: streamer.twitchUserId }, // TI：刪帳後不寫回匿名列
        data: {
          displayName: channelInfo.displayName,
          ...(channelInfo.avatarUrl ? { avatarUrl: channelInfo.avatarUrl } : {}),
        },
      });
      if (updated.count > 0) {
        await cacheManager
          .invalidateTag(CacheTags.VIEWER_CHANNELS)
          .catch((): undefined => undefined);
        await cacheManager
          .invalidateTag(`streamer:${streamer.id}`)
          .catch((): undefined => undefined);
        await cacheManager.invalidateTag(`channel:${channel.id}`).catch((): undefined => undefined); // TL
      }
    }

    // Session title/category 寫入已收斂至 stream-status/EventSub 權威路徑。
    return "synced";
  }
}

// 匯出單例
export const channelStatsSyncJob = new ChannelStatsSyncJob();
