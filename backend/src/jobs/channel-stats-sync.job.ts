/**
 * Channel Stats Sync Job
 * 定時從 Twitch API 同步頻道統計數據
 *
 * Story 3.3: 定時資料抓取與 EventSub 整合
 */

import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { unifiedTwitchService } from "../services/unified-twitch.service";
import { chatListenerManager } from "../services/chat-listener-manager";
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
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
const CHANNEL_STATS_CRON = process.env.CHANNEL_STATS_CRON || "35 * * * *";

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
  dailyStatsUpdated: number;
}

interface DailySessionRow {
  channelId: string;
  startedAt: Date;
  endedAt: Date | null;
  avgViewers: number | null;
  peakViewers: number | null;
}

// 第 1 輪審查次要項目：把 session 按與當天的重疊秒數切分後依頻道聚合。
// 跨午夜的場（例如 23:00–01:00）前一天與後一天各得 3600 秒；直播中
//（endedAt 為空）與重疊為 0 的不列入（剛好在 00:00 結束的場不算進隔天）。
function aggregateSessionsForDay(
  sessions: DailySessionRow[],
  dayStart: Date
): Map<
  string,
  { streamSeconds: number; avgViewersSum: number; peakViewers: number; count: number }
> {
  const dayEnd = new Date(dayStart);
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

  const aggMap = new Map<
    string,
    { streamSeconds: number; avgViewersSum: number; peakViewers: number; count: number }
  >();

  for (const session of sessions) {
    if (!session.endedAt) continue;
    const overlapStart = Math.max(session.startedAt.getTime(), dayStart.getTime());
    const overlapEnd = Math.min(session.endedAt.getTime(), dayEnd.getTime());
    const overlapSeconds = Math.max(0, Math.floor((overlapEnd - overlapStart) / 1000));
    if (overlapSeconds <= 0) continue;

    const current = aggMap.get(session.channelId) || {
      streamSeconds: 0,
      avgViewersSum: 0,
      peakViewers: 0,
      count: 0,
    };

    current.streamSeconds += overlapSeconds;
    current.avgViewersSum += session.avgViewers || 0;
    current.peakViewers = Math.max(current.peakViewers, session.peakViewers || 0);
    current.count += 1;

    aggMap.set(session.channelId, current);
  }

  return aggMap;
}

export const __channelStatsTestables = {
  aggregateSessionsForDay,
};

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
      if (CRON_JITTER_MAX_MS > 0) {
        const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
        if (jitterMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, jitterMs));
        }
      }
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
      return { synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 };
    }

    this.isRunning = true;
    logger.info("ChannelStatsSync", "開始執行頻道統計同步");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("ChannelStatsSync", "頻道統計同步任務暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
      return { synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 };
    }

    const result: ChannelStatsSyncResult = {
      synced: 0,
      failed: 0,
      notFound: 0,
      dailyStatsUpdated: 0,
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

      stage = "更新每日統計";
      // Update daily stats
      result.dailyStatsUpdated = await this.updateDailyStats();

      // 優化日誌：避免 "failed" 關鍵字導致日誌顯示為紅色
      const summary =
        result.failed > 0
          ? `頻道統計同步完成：成功 ${result.synced} 個、失敗 ${result.failed} 個、查無 ${result.notFound} 個、更新每日統計 ${result.dailyStatsUpdated} 筆`
          : `頻道統計同步完成：成功 ${result.synced} 個、查無 ${result.notFound} 個、更新每日統計 ${result.dailyStatsUpdated} 筆`;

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

  /**
   * Update/Create daily stats
   *
   * 第 1 輪審查次要項目：跨午夜 session 之前完全遺失——每小時只算「今天」，
   * 且只取 startedAt >= 今天、endedAt 不為空的 session。23:00–01:00 的場
   * 在第 1 天還沒結束（endedAt 為空）所以不算，第 2 天 startedAt < 今天
   * 所以也不算，永遠寫不進 channel_daily_stats。
   * 改為：每次執行同時算昨天與今天（午夜後的第一次執行回補昨天；每天最後
   * 一次是 23:35，之後 00:35 那次只算新的一天會掉資料），以 UTC 午夜為
   * 邊界，取與當天重疊的 session，按重疊秒數切分（23:00–01:00 的場：
   * 前一天 3600 秒、後一天 3600 秒）。durationSeconds 語意與
   * endedAt - startedAt 一致（結束 session 時以此公式寫入），所以重疊秒數
   * 直接由 startedAt/endedAt 算出。
   * 注意：連續超過 2 個午夜的直播（極少見），最早那幾天不會被回補。
   */
  private async updateDailyStats(): Promise<number> {
    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setUTCDate(yesterdayStart.getUTCDate() - 1);

    let updated = 0;
    for (const dayStart of [yesterdayStart, todayStart]) {
      updated += await this.updateDailyStatsForDay(dayStart);
    }
    return updated;
  }

  private async updateDailyStatsForDay(dayStart: Date): Promise<number> {
    const dayEnd = new Date(dayStart);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    // 日期用 'YYYY-MM-DD' 字串傳入，避免受 DB session 時區影響。
    const dayKey = dayStart.toISOString().slice(0, 10);

    // 與當天重疊的 session：endedAt 嚴格大於今天開始（剛好在 00:00 結束的
    // 不算進隔天的 streamCount），startedAt 早於明天開始。endedAt 為空
    // （直播中）的 session 還沒結束，不列入。
    // YY：唯讀查詢加逾時（其後 upsert 寫入不包，卡住交看門狗）
    const sessions = await withTimeout(
      prisma.streamSession.findMany({
        where: {
          startedAt: { lt: dayEnd },
          endedAt: { gt: dayStart },
        },
        select: {
          channelId: true,
          startedAt: true,
          endedAt: true,
          avgViewers: true,
          peakViewers: true,
        },
      }),
      API_TIMEOUT_MS.LONG,
      "channel-stats daily sessions query timed out"
    );

    const aggMap = aggregateSessionsForDay(sessions, dayStart);

    const entries = Array.from(aggMap.entries()).map(([channelId, value]) => ({
      channelId,
      streamSeconds: value.streamSeconds,
      avgViewers: value.count > 0 ? Math.round(value.avgViewersSum / value.count) : null,
      peakViewers: value.peakViewers,
      count: value.count,
    }));

    // Update or create daily stats（set-based SQL upsert）
    let updated = 0;

    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);
      const values = batch.map((stats) => {
        return Prisma.sql`(
          ${stats.channelId}::text,
          ${dayKey}::date,
          ${stats.streamSeconds}::integer,
          ${stats.count}::integer,
          ${stats.avgViewers}::integer,
          ${stats.peakViewers}::integer
        )`;
      });

      await runWithWriteGuard(WriteGuardKeys.CHANNEL_STATS_DAILY_UPSERT, () =>
        prisma.$executeRaw(Prisma.sql`
          WITH src("channelId", date, "streamSeconds", "streamCount", "avgViewers", "peakViewers") AS (
            VALUES ${Prisma.join(values)}
          )
          INSERT INTO channel_daily_stats (
            id,
            "channelId",
            date,
            "streamSeconds",
            "streamCount",
            "avgViewers",
            "peakViewers",
            "updatedAt"
          )
          SELECT
            gen_random_uuid()::text AS id,
            src."channelId",
            src.date,
            src."streamSeconds",
            src."streamCount",
            src."avgViewers",
            src."peakViewers",
            CURRENT_TIMESTAMP
          FROM src
          WHERE 1 = 1
          ON CONFLICT("channelId", date) DO UPDATE SET
            "streamSeconds" = excluded."streamSeconds",
            "streamCount" = excluded."streamCount",
            "avgViewers" = excluded."avgViewers",
            "peakViewers" = excluded."peakViewers",
            "updatedAt" = CURRENT_TIMESTAMP
        `)
      );
      updated += batch.length;
    }

    return updated;
  }
}

// 匯出單例
export const channelStatsSyncJob = new ChannelStatsSyncJob();
