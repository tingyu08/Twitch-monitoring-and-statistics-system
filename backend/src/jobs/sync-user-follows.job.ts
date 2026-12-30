/**
 * Sync User Follows Job
 * 定時同步使用者的 Twitch 追蹤名單 (使用 Twurple)
 *
 * 使用者追蹤頻道與全域監控
 *
 * cron 版與登入版的同步核心在 services/follow-sync.service.ts
 * （登入版 triggerFollowSyncForUser 亦在該檔）；摘要刷新佇列與
 * 維護狀態在 services/summary-refresh-queue.service.ts，
 * handler 由 ./summary-refresh-wiring 註冊。本檔只留 cron 包裝：
 * token 取得、統計/熔斷、孤兒頻道清理。
 */

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { twurpleHelixService, type FollowedChannelsStatus } from "../services/twitch-helix.service";
import { DB_RETRY_OPTIONS, syncFollowsForOwner } from "../services/follow-sync.service";
import { scheduleSummaryRefresh } from "../services/summary-refresh-queue.service";
import { endOpenSessionsForDisabledChannels } from "../services/stream-session.service";
import { wakePersistedWatchTimeTargets } from "../services/watch-time-recalc-wakeup";
import "./summary-refresh-wiring";
import { hashLogId } from "../utils/log-hash";
import { readEnv } from "../config/env-schema";
import { logger } from "../utils/logger";
import { awaitCronJitter, stopCronTask } from "../utils/cron-task";
import { decryptToken } from "../utils/crypto.utils";
import { cacheManager } from "../utils/cache-manager";
import { CacheTags } from "../constants";
import { retryDatabaseOperation } from "../utils/db-retry";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { armJobStuckWatchdog, HOURLY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { importPLimit } from "../utils/esm-import";
import { twurpleEventSubService } from "../services/twurple-eventsub.service";
import { AccountType, ChannelSource, TokenStatus, type AccountTypeValue } from "../types/db-values";

type TransactionClient = Prisma.TransactionClient;

// 每小時第 50 分鐘執行（錯開 channelStatsSyncJob 的第 35 分鐘執行）
const SYNC_FOLLOWS_CRON = readEnv("SYNC_FOLLOWS_CRON") ?? "50 * * * *";

// 並發控制：同時最多處理 5 個使用者
const CONCURRENCY_LIMIT = 5;
const TOKEN_QUERY_BATCH_SIZE = 200;
const DB_JITTER_MAX_MS = readEnv("SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "sync-user-follows";
// 摘要強制刷新間隔。用 23.5 小時而非 24：cron 每小時
// 一輪且帶 0-5 秒 jitter，24 小時門檻可能差幾秒拖到第 25 小時才 force。
const SUMMARY_FORCE_REFRESH_INTERVAL_MS = 23.5 * 60 * 60 * 1000;

/**
 * 可停止監控的外部頻道：沒有人追蹤，也沒有任何觀眾的全時段統計列。
 * 觀眾清單除了追蹤，還會列出看過或留言過的頻道；停止監控後直播狀態
 * 固定為離線，只看追蹤就停用的話，退追但仍在看的觀眾會看到直播中的
 * 頻道顯示離線。刪帳頻道（streamerId 為 null）例外：無人追蹤就必須
 * 停用，保留清理才能接著匿名化。
 */
const UNLISTED_CHANNEL_WHERE: Prisma.ChannelWhereInput = {
  source: ChannelSource.EXTERNAL,
  isMonitored: true,
  userFollows: { none: {} },
  OR: [{ streamerId: null }, { viewerLifetimeStats: { none: {} } }],
};

export interface SyncUserFollowsResult {
  usersProcessed: number;
  channelsCreated: number;
  followsCreated: number;
  followsRemoved: number;
  channelsDeactivated: number;
  // Monitoring fields
  usersFailed: number;
  /** 追蹤清單被截斷（超過 MAX_FOLLOWS）的人數：同步算成功，但刪除被跳過 */
  usersTruncated: number;
  totalMonitoredChannels: number;
  executionTimeMs: number;
}

function emptySyncUserFollowsResult(): SyncUserFollowsResult {
  return {
    usersProcessed: 0,
    channelsCreated: 0,
    followsCreated: 0,
    followsRemoved: 0,
    channelsDeactivated: 0,
    usersFailed: 0,
    usersTruncated: 0,
    totalMonitoredChannels: 0,
    executionTimeMs: 0,
  };
}

export class SyncUserFollowsJob {
  private isRunning = false;
  // 上次 force 摘要刷新的時間（記憶體即可：重啟首輪 force 一次，
  // 成本上限等同每小時全刷；持久化會被維護狀態 Lua 丟欄位）。
  private lastForceSummaryRefreshAt: number | null = null;

  private async withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
    return retryDatabaseOperation(operation, DB_RETRY_OPTIONS);
  }

  private scheduledTask: ScheduledTask | null = null;

  /** 停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    stopCronTask(this.scheduledTask);
    this.scheduledTask = null;
  }

  /** 啟動 Cron Job（冪等，已啟動回既有 task）。 */
  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info("Jobs", `📋 Sync User Follows Job 已排程: ${SYNC_FOLLOWS_CRON}`);

    this.scheduledTask = cron.schedule(SYNC_FOLLOWS_CRON, async () => {
      await awaitCronJitter(DB_JITTER_MAX_MS);
      await this.execute();
    });
    return this.scheduledTask;
  }

  /**
   * 執行追蹤名單同步
   */
  async execute(options?: { forceSummaryRefresh?: boolean }): Promise<SyncUserFollowsResult> {
    // 批次 job 走 job 連線池
    if (!isBackgroundDbContext()) {
      return runWithBackgroundDb(() => this.execute(options));
    }
    if (this.isRunning) {
      logger.debug("Jobs", "Sync User Follows Job 正在執行中，跳過...");
      return emptySyncUserFollowsResult();
    }

    this.isRunning = true;
    const startTime = Date.now();
    logger.debug("Jobs", "開始同步使用者追蹤名單...");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("Jobs", "Sync User Follows Job 暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
      return emptySyncUserFollowsResult();
    }

    // 卡住看門狗（熔斷略過路徑在上方已 return、不啟動）
    let stage = "讀取使用者清單";
    const disarmWatchdog = armJobStuckWatchdog(
      JOB_CIRCUIT_BREAKER_NAME,
      HOURLY_JOB_STUCK_MS,
      () => stage
    );
    const result = emptySyncUserFollowsResult();

    try {
      // 1. 獲取所有有 user:read:follows 權限的使用者
      const usersWithFollowScope = await this.getUsersWithFollowScope();
      logger.debug("Jobs", `找到 ${usersWithFollowScope.length} 個有追蹤權限的使用者`);

      // 首輪（啟動後第一次）與距上次 force 超過
      // 23.5 小時的那輪，無差異也強制排摘要刷新當兜底（刷新失敗放棄/
      // commit 後當機遺失時，gate 後看不到差異不會自行補排）。時間戳
      // 在使用者清單讀取成功後才更新：清單讀取失敗（DB 錯誤）不消耗
      // 本次 force，下一輪仍會 force；熔斷跳過在更前面，也不消耗。
      // 覆蓋範圍僅 ACTIVE 且有 follows scope 的 token，失效者靠登入 force。
      const nowMs = Date.now();
      const forceSummaryRefresh =
        options?.forceSummaryRefresh ??
        (this.lastForceSummaryRefreshAt === null ||
          nowMs - this.lastForceSummaryRefreshAt >= SUMMARY_FORCE_REFRESH_INTERVAL_MS);
      if (forceSummaryRefresh) {
        this.lastForceSummaryRefreshAt = nowMs;
      }

      stage = "逐使用者同步追蹤名單";
      // 2. 對每個使用者同步追蹤名單 (使用並發控制)
      const { default: pLimit } = await importPLimit();
      const limit = pLimit(CONCURRENCY_LIMIT);

      const USER_CHUNK_SIZE = 100;
      for (let i = 0; i < usersWithFollowScope.length; i += USER_CHUNK_SIZE) {
        const userChunk = usersWithFollowScope.slice(i, i + USER_CHUNK_SIZE);
        const taskResults = await Promise.all(
          userChunk.map((user) =>
            limit(async () => {
              try {
                const userResult = await this.syncUserFollows(user, forceSummaryRefresh);
                return {
                  success: true,
                  followStatus: userResult.followStatus,
                  writeFailures: userResult.writeFailures,
                  channelsCreated: userResult.channelsCreated,
                  followsCreated: userResult.followsCreated,
                  followsRemoved: userResult.followsRemoved,
                };
              } catch (error) {
                // twitchUserId 以 hashLogId 短 hash 記錄
                logger.error(
                  "Jobs",
                  `同步使用者追蹤名單失敗 (user=${hashLogId(user.twitchUserId)})`,
                  error
                );
                return {
                  success: false,
                  followStatus: "error" as FollowedChannelsStatus,
                  writeFailures: 0,
                  channelsCreated: 0,
                  followsCreated: 0,
                  followsRemoved: 0,
                };
              }
            })
          )
        );

        for (const taskResult of taskResults) {
          if (taskResult.success) {
            // 清單抓取失敗（error）算失敗：upsert 的資料保留，但不計入已處理；
            // 清單被截斷（truncated）算成功，但另外計數（每輪都可能發生，不能算失敗）。
            // 整批寫入失敗（writeFailures>0）算失敗，
            // 不可記 usersProcessed 讓 job-status 假成功
            if (taskResult.followStatus === "error" || taskResult.writeFailures > 0) {
              result.usersFailed++;
            } else {
              result.usersProcessed++;
              if (taskResult.followStatus === "truncated") {
                result.usersTruncated++;
              }
            }
            result.channelsCreated += taskResult.channelsCreated;
            result.followsCreated += taskResult.followsCreated;
            result.followsRemoved += taskResult.followsRemoved;
          } else {
            result.usersFailed++;
          }
        }
      }

      stage = "清理孤兒頻道";
      // 3. 停用不再出現在任何清單上的 external 頻道，恢復仍在清單上的
      result.channelsDeactivated = await this.cleanupUnfollowedChannels();
      await this.resumeListedChannels();

      // 4. 獲取目前監控中的頻道總數
      result.totalMonitoredChannels = await this.getMonitoredChannelCountSafe();

      // 5. 計算執行時間
      result.executionTimeMs = Date.now() - startTime;

      // 6. 輸出完整監控日誌
      logger.info(
        "Jobs",
        `✅ Sync User Follows Job 完成: ${result.usersProcessed} 使用者, ` +
          `${result.channelsCreated} 新頻道, ${result.followsCreated} 新追蹤, ` +
          `${result.followsRemoved} 移除追蹤, ${result.channelsDeactivated} 停用頻道, ` +
          `${result.usersFailed} 失敗, ` +
          (result.usersTruncated > 0 ? `${result.usersTruncated} 截斷, ` : "") +
          `${result.totalMonitoredChannels} 監控中, ` +
          `耗時 ${result.executionTimeMs}ms`
      );

      // 業務成敗記 job-status（以前 usersFailed>0 也只記
      // 熔斷器 success，health 看不到）；熔斷器呼叫維持不變。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.usersProcessed,
        failed: result.usersFailed,
        incomplete: result.usersTruncated > 0,
      });
      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);

      return result;
    } catch (error) {
      result.executionTimeMs = Date.now() - startTime;
      logger.error("Jobs", "❌ Sync User Follows Job 執行失敗", error);
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
      result.usersFailed += 1;
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: result.usersProcessed,
        failed: result.usersFailed,
        incomplete: result.usersTruncated > 0,
        error,
      });
      return result;
    } finally {
      disarmWatchdog();
      this.isRunning = false;
    }
  }

  /**
   * 獲取所有有 user:read:follows 權限的使用者
   */
  private async getUsersWithFollowScope(): Promise<
    Array<{
      id: string;
      twitchUserId: string;
      userType: AccountTypeValue;
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      tokenId: string;
    }>
  > {
    const users: Array<{
      id: string;
      twitchUserId: string;
      userType: AccountTypeValue;
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      tokenId: string;
    }> = [];

    // 獲取有 user:read:follows scope 的 Streamer tokens（分頁）
    // 注意：統一登入後，streamer token 也會有 viewerId
    let streamerCursorId: string | undefined;
    while (true) {
      // 唯讀分頁查詢在 retry 內層加逾時（TimeoutError 非 transient
      // 不重試）；寫入路徑不包，卡住交看門狗。
      const streamerTokens = await this.withDbRetry(() =>
        withTimeout(
          prisma.twitchToken.findMany({
            where: {
              ownerType: AccountType.STREAMER,
              streamerId: { not: null },
              // 失效 token 不要每小時拿去打 Twitch
              status: TokenStatus.ACTIVE,
              scopes: { contains: "user:read:follows" },
              ...(streamerCursorId ? { id: { gt: streamerCursorId } } : {}),
            },
            include: { streamer: true, viewer: true },
            orderBy: { id: "asc" },
            take: TOKEN_QUERY_BATCH_SIZE,
          }),
          API_TIMEOUT_MS.LONG,
          "sync-user-follows token query timed out"
        )
      );

      if (streamerTokens.length === 0) {
        break;
      }

      for (const token of streamerTokens) {
        if (token.streamer && token.streamerId) {
          // 優先使用 viewerId（因為前端查詢使用 viewerId）
          // 如果沒有 viewerId，則使用 streamerId
          const userId = token.viewerId || token.streamerId;
          const userType = token.viewerId ? AccountType.VIEWER : AccountType.STREAMER;

          users.push({
            id: userId,
            twitchUserId: token.streamer.twitchUserId,
            userType,
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            expiresAt: token.expiresAt,
            tokenId: token.id,
          });
        }
      }

      streamerCursorId = streamerTokens[streamerTokens.length - 1]?.id;
      if (streamerTokens.length < TOKEN_QUERY_BATCH_SIZE) {
        break;
      }
    }

    // 獲取有 user:read:follows scope 的 Viewer tokens（分頁）
    let viewerCursorId: string | undefined;
    while (true) {
      const viewerTokens = await this.withDbRetry(() =>
        withTimeout(
          prisma.twitchToken.findMany({
            where: {
              ownerType: AccountType.VIEWER,
              viewerId: { not: null },
              status: TokenStatus.ACTIVE,
              scopes: { contains: "user:read:follows" },
              ...(viewerCursorId ? { id: { gt: viewerCursorId } } : {}),
            },
            include: { viewer: true },
            orderBy: { id: "asc" },
            take: TOKEN_QUERY_BATCH_SIZE,
          }),
          API_TIMEOUT_MS.LONG,
          "sync-user-follows token query timed out"
        )
      );

      if (viewerTokens.length === 0) {
        break;
      }

      for (const token of viewerTokens) {
        if (token.viewer && token.viewerId) {
          users.push({
            id: token.viewerId,
            twitchUserId: token.viewer.twitchUserId,
            userType: AccountType.VIEWER,
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            expiresAt: token.expiresAt,
            tokenId: token.id,
          });
        }
      }

      viewerCursorId = viewerTokens[viewerTokens.length - 1]?.id;
      if (viewerTokens.length < TOKEN_QUERY_BATCH_SIZE) {
        break;
      }
    }

    return users;
  }

  /**
   * 同步單一使用者的追蹤名單（薄包裝：核心在 follow-sync.service，
   * cron 版用完整 token 資訊以支援自動刷新）
   */
  private async syncUserFollows(
    user: {
      id: string;
      twitchUserId: string;
      userType: AccountTypeValue;
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      tokenId: string;
    },
    forceSummaryRefresh: boolean
  ): Promise<{
    channelsCreated: number;
    followsCreated: number;
    followsRemoved: number;
    followStatus: FollowedChannelsStatus;
    writeFailures: number;
  }> {
    const decryptedAccessToken = decryptToken(user.accessToken);
    const decryptedRefreshToken = user.refreshToken ? decryptToken(user.refreshToken) : "";

    const result = await syncFollowsForOwner({
      ownerId: user.id,
      ownerType: user.userType,
      twitchUserId: user.twitchUserId,
      // 函式形式：核心先讀完 DB 既有追蹤才抓 Twitch
      fetchFollows: () =>
        twurpleHelixService.getFollowedChannels(
          user.twitchUserId,
          undefined, // 不使用舊的 userAccessToken 參數
          {
            accessToken: decryptedAccessToken,
            refreshToken: decryptedRefreshToken,
            expiresAt: user.expiresAt,
            tokenId: user.tokenId,
          }
        ),
      onFollowsWritten: () => scheduleSummaryRefresh(user.id),
      forceSummaryRefresh,
    });

    return {
      channelsCreated: result.channelsCreated,
      followsCreated: result.followsCreated,
      followsRemoved: result.followsRemoved,
      followStatus: result.followStatus,
      writeFailures: result.writeFailures,
    };
  }

  /**
   * 停用不再出現在任何人清單上的外部頻道
   */
  private async cleanupUnfollowedChannels(): Promise<number> {
    const orphanedChannels = await this.withDbRetry(() =>
      withTimeout(
        prisma.channel.findMany({
          where: UNLISTED_CHANNEL_WHERE,
          select: { id: true, streamerId: true },
        }),
        API_TIMEOUT_MS.LONG,
        "sync-user-follows orphan channel query timed out"
      )
    );

    if (orphanedChannels.length === 0) {
      return 0;
    }

    // 使用 updateMany 批次更新（修復 N+1 問題）
    const orphanedIds = orphanedChannels.map((c: { id: string }) => c.id);
    // 移除列表請求的 Helix 校正後，停止監控的頻道不會再被
    // stream-status job 掃到，isLive 會永遠停在 true。停用時一併重設直播快取欄位，
    // 並在同一 transaction 關閉仍開著的 session（只關本次真的被停用的頻道）。
    let closedSessions = 0;
    const updated = await this.withDbRetry(() =>
      prisma.$transaction(
        async (tx: TransactionClient) => {
          const result = await tx.channel.updateMany({
            where: { ...UNLISTED_CHANNEL_WHERE, id: { in: orphanedIds } },
            data: {
              isMonitored: false,
              isLive: false,
              currentViewerCount: 0,
              currentStreamStartedAt: null,
              // 停用時一併清空，日後重新啟用（含 upsert 衝突路徑）時視為首查
              lastLiveCheckAt: null,
            },
          });
          if (result.count > 0) {
            // 關 session 統一走 stream-session.service 上限版
            // （中斷過久以最後 metric 結束，avgViewers 以真平均覆寫），
            // 同交易排關台前留言者的 watch-time 重算待辦。
            closedSessions = await endOpenSessionsForDisabledChannels(tx, orphanedIds);
          }
          return result;
        },
        // 待辦入列 FK 等待比照結束交易（stream-session.service）
        { maxWait: 6000, timeout: 15000 }
      )
    );
    if (closedSessions > 0) {
      wakePersistedWatchTimeTargets();
    }

    logger.info("Jobs", `🧹 停用 ${updated.count} 個無人追蹤也無觀看紀錄的外部頻道`);

    if (updated.count > 0) {
      // 停用改了 isLive 並關 session，失效追蹤列表與頻道快取
      try {
        await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
        for (const orphaned of orphanedChannels) {
          await cacheManager.invalidateTag(`channel:${orphaned.id}`);
          if (orphaned.streamerId) {
            await cacheManager.invalidateTag(`streamer:${orphaned.streamerId}`);
          }
        }
      } catch (error) {
        logger.warn("Jobs", "停用頻道後快取失效失敗", error);
      }
      // 停用後立即對帳 EventSub，取消已停用頻道的訂閱，
      // 不等 30 分鐘週期（期間的 online 事件也會被 isMonitored 條件擋下）。
      // fire-and-forget；未初始化時 reconcile 直接返回，失敗只記錄，不影響同步結果。
      void twurpleEventSubService.reconcileSubscriptions().catch((error: unknown) => {
        logger.warn("Jobs", "停用頻道後 EventSub 對帳失敗", error);
      });
    }

    return updated.count;
  }

  /**
   * 恢復監控仍在觀眾清單上、但已停用的外部頻道（例如停用後才有人
   * 觀看）。這些頻道沒有人追蹤，追蹤同步不會恢復它們。直播快取一併
   * 重設，直播狀態 job 下一輪才會視為首查。刪帳頻道不恢復，其中已
   * 匿名化者帶假 Twitch ID，進 Helix 批次會整批失敗。
   */
  private async resumeListedChannels(): Promise<void> {
    const { count } = await this.withDbRetry(() =>
      prisma.channel.updateMany({
        where: {
          source: ChannelSource.EXTERNAL,
          isMonitored: false,
          streamerId: { not: null },
          viewerLifetimeStats: { some: {} },
        },
        data: {
          isMonitored: true,
          isLive: false,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          lastLiveCheckAt: null,
        },
      })
    );
    if (count > 0) {
      logger.info("Jobs", `恢復監控 ${count} 個仍在觀眾清單上的外部頻道`);
    }
  }

  /**
   * 獲取目前監控中的頻道總數（只供 log/回傳，逾時或失敗
   * 不可讓已做完的一輪變 partial/failure，catch 後 warn 回 0）
   */
  private async getMonitoredChannelCountSafe(): Promise<number> {
    try {
      return await this.getMonitoredChannelCount();
    } catch (error) {
      logger.warn("Jobs", "取得監控中頻道總數失敗（不影響本輪結果）", error);
      return 0;
    }
  }

  private async getMonitoredChannelCount(): Promise<number> {
    const count = await this.withDbRetry(() =>
      withTimeout(
        prisma.channel.count({
          where: { isMonitored: true },
        }),
        API_TIMEOUT_MS.LONG,
        "sync-user-follows monitored channel count timed out"
      )
    );
    return count;
  }
}

// 匯出單例
export const syncUserFollowsJob = new SyncUserFollowsJob();
