/**
 * Sync User Follows Job
 * 定時同步使用者的 Twitch 追蹤名單 (使用 Twurple)
 *
 * Story 3.6: 使用者追蹤頻道與全域監控
 *
 * cron 版與登入版的同步核心已合併至
 * services/follow-sync.service.ts，本檔只留兩個薄包裝與摘要/開台
 * 刷新維護狀態、孤兒頻道清理。
 */

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import path from "path";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { twurpleHelixService, type FollowedChannelsStatus } from "../services/twitch-helix.service";
import { DB_RETRY_OPTIONS, syncFollowsForOwner } from "../services/follow-sync.service";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import { decryptToken } from "../utils/crypto.utils";
import { cacheManager } from "../utils/cache-manager";
import { CacheTags } from "../constants";
import { retryDatabaseOperation } from "../utils/db-retry";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";
import { importPLimit } from "../utils/esm-import";
import { isRedisEnabled, redisGetJsonRaw, redisMergeFollowSyncState } from "../utils/redis-client";
// ARC-2 例外：摘要刷新實作在 modules/viewer/viewer.service（與 viewer 查詢共用快取），暫留。
// eslint-disable-next-line no-restricted-imports
import { refreshViewerChannelSummaryForViewer } from "../modules/viewer/viewer.service";
import { twurpleEventSubService } from "../services/twurple-eventsub.service";
import { AccountType, ChannelSource, TokenStatus, type AccountTypeValue } from "../types/db-values";

type TransactionClient = Prisma.TransactionClient;

// P1 Fix: 每小時第 30 分鐘執行（錯開 channelStatsSyncJob 的第 10 分鐘執行）
const SYNC_FOLLOWS_CRON = process.env.SYNC_FOLLOWS_CRON || "50 * * * *";

// 並發控制：同時最多處理 5 個使用者
const CONCURRENCY_LIMIT = 5;
const TOKEN_QUERY_BATCH_SIZE = 200;
const DB_JITTER_MAX_MS = Number.parseInt(
  process.env.SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS || "5000",
  10
);
const JOB_CIRCUIT_BREAKER_NAME = "sync-user-follows";
const SUMMARY_REFRESH_DEBOUNCE_MS = Number(process.env.SUMMARY_REFRESH_DEBOUNCE_MS || 30000);
const SUMMARY_REFRESH_BATCH_SIZE = Number(process.env.SUMMARY_REFRESH_BATCH_SIZE || 50);
const SUMMARY_REFRESH_CONCURRENCY = Number(process.env.SUMMARY_REFRESH_CONCURRENCY || 4);
const LIVE_STATUS_REFRESH_DEBOUNCE_MS = Number(
  process.env.LIVE_STATUS_REFRESH_DEBOUNCE_MS || 20000
);
// 部署重建容器會丟棄容器內 tmp；正式環境以 FOLLOW_SYNC_STATE_PATH
// 指向 volume 掛載路徑（見 deploy/vps/README.md），未設才用 cwd/tmp
const FOLLOW_SYNC_MAINTENANCE_STATE_PATH =
  process.env.FOLLOW_SYNC_STATE_PATH ||
  path.join(process.cwd(), "tmp", "follow-sync-maintenance-state.json");
const FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY = "jobs:follow-sync:maintenance-state";
const FOLLOW_SYNC_MAINTENANCE_STATE_TTL_SECONDS = 24 * 60 * 60;

// 單一 viewer 摘要刷新失敗的最多嘗試次數（含第一次）。
const SUMMARY_REFRESH_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.SUMMARY_REFRESH_MAX_ATTEMPTS || 3) || 3
);

const pendingSummaryRefreshViewerIds = new Set<string>();
// 已從 pending 取出、正在刷新的 viewer。持久化時與 pending
// 合併寫入，關機 flush 時進行中的 id 不會遺失；每筆成功或放回/放棄後才移除。
const inFlightSummaryRefreshViewerIds = new Set<string>();
const summaryRefreshFailureCounts = new Map<string, number>();
let summaryRefreshTimer: NodeJS.Timeout | null = null;
let liveStatusRefreshTimer: NodeJS.Timeout | null = null;
let isLiveStatusRefreshing = false;
let liveStatusRefreshPendingFlag = false;
let liveStatusClearedAt = 0;
const adoptedSummaryViewerAddedAt = new Map<string, number>();
let maintenanceStateLoaded = false;
let maintenanceStateLoading: Promise<void> | null = null;
let maintenanceStatePersisting = false;
let maintenanceStatePersistQueued = false;
// 本實例上次寫出的 payload 快照，只採用遠端新增的 id
// 本實例完成時間，遠端快照比完成舊的 id 不再採用（防多實例乒乓）
const completedSummaryViewerAt = new Map<string, number>();
const completedSinceWriteSummaryViewerIds = new Map<string, number>();

async function ensureMaintenanceStateLoaded(): Promise<void> {
  if (maintenanceStateLoaded) {
    return;
  }

  if (maintenanceStateLoading) {
    await maintenanceStateLoading;
    return;
  }

  maintenanceStateLoading = (async () => {
    try {
      let parsed: {
        pendingSummaryViewerIds?: string[];
        liveStatusRefreshPending?: boolean;
      } | null = null;

      if (isRedisEnabled()) {
        parsed = await redisGetJsonRaw<{
          pendingSummaryViewerIds?: string[];
          liveStatusRefreshPending?: boolean;
        }>(FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY);
      }

      if (!parsed) {
        const raw = await readFile(FOLLOW_SYNC_MAINTENANCE_STATE_PATH, "utf8");
        parsed = JSON.parse(raw) as {
          pendingSummaryViewerIds?: string[];
          liveStatusRefreshPending?: boolean;
        };
      }

      for (const viewerId of Array.isArray(parsed.pendingSummaryViewerIds)
        ? parsed.pendingSummaryViewerIds
        : []) {
        if (viewerId) {
          pendingSummaryRefreshViewerIds.add(viewerId);
        }
      }

      if (parsed.liveStatusRefreshPending) {
        scheduleLiveStatusRefresh();
      }

      // 關機存下的 summary 待辦重啟後要排 flush，
      // 否則要等之後別人的追蹤變動才會一起刷新，summary 一直是舊的。
      if (pendingSummaryRefreshViewerIds.size > 0) {
        scheduleSummaryFlushTimer();
      }
    } catch (error) {
      // 檔案不存在屬正常；其他錯誤（權限/損壞）要留 log
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        logger.warn("SyncUserFollows", "Failed to load maintenance state", error);
      }
    } finally {
      maintenanceStateLoaded = true;
    }
  })();

  await maintenanceStateLoading;
  maintenanceStateLoading = null;
}

async function persistMaintenanceState(): Promise<void> {
  if (maintenanceStatePersisting) {
    maintenanceStatePersistQueued = true;
    return;
  }

  maintenanceStatePersisting = true;
  try {
    const statePayload = {
      pendingSummaryViewerIds: Array.from(
        new Set([...pendingSummaryRefreshViewerIds, ...inFlightSummaryRefreshViewerIds])
      ),
      liveStatusRefreshPending:
        liveStatusRefreshPendingFlag || Boolean(liveStatusRefreshTimer) || isLiveStatusRefreshing,
      updatedAt: Date.now(),
    };

    if (isRedisEnabled()) {
      // Lua 原子合併，避免並發覆蓋其他實例的待刷新 id
      const completedSnapshot = Array.from(
        completedSinceWriteSummaryViewerIds,
        ([id, completedAt]) => ({ id, completedAt })
      );
      const merged = await redisMergeFollowSyncState(
        FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY,
        statePayload.pendingSummaryViewerIds.map((id) => ({
          id,
          addedAt: adoptedSummaryViewerAddedAt.get(id),
        })),
        completedSnapshot,
        statePayload.liveStatusRefreshPending,
        liveStatusClearedAt,
        FOLLOW_SYNC_MAINTENANCE_STATE_TTL_SECONDS
      );
      if (merged) {
        for (const { id, completedAt } of completedSnapshot) {
          if (completedSinceWriteSummaryViewerIds.get(id) === completedAt) {
            completedSinceWriteSummaryViewerIds.delete(id);
          }
        }
        for (const viewerId of Array.isArray(merged.pendingSummaryViewerIds)
          ? merged.pendingSummaryViewerIds
          : []) {
          if (
            viewerId &&
            (completedSummaryViewerAt.get(viewerId) ?? 0) <
              (merged.pendingSummaryViewerAddedAt?.[viewerId] ?? merged.updatedAt) &&
            !pendingSummaryRefreshViewerIds.has(viewerId) &&
            !inFlightSummaryRefreshViewerIds.has(viewerId)
          ) {
            pendingSummaryRefreshViewerIds.add(viewerId);
            const addedAt = merged.pendingSummaryViewerAddedAt?.[viewerId];
            if (addedAt) adoptedSummaryViewerAddedAt.set(viewerId, addedAt);
          }
        }
        if (pendingSummaryRefreshViewerIds.size > 0) {
          scheduleSummaryFlushTimer();
        }
      }
    }

    if (!isRedisEnabled()) {
      completedSinceWriteSummaryViewerIds.clear();
    }
    await mkdir(path.dirname(FOLLOW_SYNC_MAINTENANCE_STATE_PATH), { recursive: true });
    // 原子寫入（暫存檔 + rename）。直接 writeFile 時程序
    // 在寫入中途被 kill（部署強制退出/OOM）會留下半截 JSON，下次啟動
    // 解析失敗、整份待刷新狀態遺失（無 Redis 時檔案是唯一持久化來源）。
    const tmpPath = `${FOLLOW_SYNC_MAINTENANCE_STATE_PATH}.tmp-${process.pid}`;
    await writeFile(tmpPath, JSON.stringify(statePayload, null, 2), "utf8");
    await rename(tmpPath, FOLLOW_SYNC_MAINTENANCE_STATE_PATH);
  } catch (error) {
    logger.warn("Jobs", "無法持久化 follow-sync 維護狀態", error);
  } finally {
    maintenanceStatePersisting = false;
    if (maintenanceStatePersistQueued) {
      maintenanceStatePersistQueued = false;
      await persistMaintenanceState();
    }
  }
}

// flush in-flight 旗標，避免 timer 在上一輪尚未跑完時觸發第二輪重疊執行
let isSummaryRefreshFlushing = false;

async function flushPendingSummaryRefreshes(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  // 已有一輪在跑就直接返回；新加入的 pending 由進行中那輪結束時重排 timer。
  if (isSummaryRefreshFlushing) {
    return;
  }

  if (pendingSummaryRefreshViewerIds.size === 0) {
    await persistMaintenanceState();
    return;
  }

  isSummaryRefreshFlushing = true;
  try {
    await runSummaryRefreshFlush();
  } finally {
    isSummaryRefreshFlushing = false;
  }

  // 有失敗放回（或刷新期間新加入）的 viewer 時重排 timer；
  // debounce 間隔同時當作重試退避。
  if (pendingSummaryRefreshViewerIds.size > 0) {
    scheduleSummaryFlushTimer();
  }
}

async function runSummaryRefreshFlush(): Promise<void> {
  const viewerIds = Array.from(pendingSummaryRefreshViewerIds);
  pendingSummaryRefreshViewerIds.clear();
  for (const viewerId of viewerIds) {
    inFlightSummaryRefreshViewerIds.add(viewerId);
  }

  const { default: pLimit } = await importPLimit();
  const limit = pLimit(Math.max(1, SUMMARY_REFRESH_CONCURRENCY));

  for (let i = 0; i < viewerIds.length; i += SUMMARY_REFRESH_BATCH_SIZE) {
    const batch = viewerIds.slice(i, i + SUMMARY_REFRESH_BATCH_SIZE);
    await Promise.all(
      batch.map((viewerId) =>
        limit(async () => {
          try {
            await refreshViewerChannelSummaryForViewer(viewerId);
            await cacheManager.invalidateTag(`viewer:${viewerId}`);
            summaryRefreshFailureCounts.delete(viewerId);
            // 先 delete 再 set 更新插入序，上限淘汰不刪剛完成的項目
            completedSummaryViewerAt.delete(viewerId);
            completedSummaryViewerAt.set(viewerId, Date.now());
            completedSinceWriteSummaryViewerIds.delete(viewerId);
            completedSinceWriteSummaryViewerIds.set(viewerId, Date.now());
            // Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
            // 避免 Map 無限長且每次 persist 全量序列化
            while (completedSinceWriteSummaryViewerIds.size > 10000) {
              const oldest = completedSinceWriteSummaryViewerIds.keys().next().value;
              if (!oldest) break;
              completedSinceWriteSummaryViewerIds.delete(oldest);
            }
            adoptedSummaryViewerAddedAt.delete(viewerId);
            if (completedSummaryViewerAt.size > 10000) {
              // 依插入順序從頭淘汰，避免每筆全掃
              for (const id of completedSummaryViewerAt.keys()) {
                if (completedSummaryViewerAt.size <= 10000) break;
                completedSummaryViewerAt.delete(id);
              }
            }
          } catch (error) {
            // 失敗不再直接丟掉，放回 pending 等下一輪重試，
            // 超過嘗試上限才放棄（避免永久失敗的 viewer 無限重排）。
            // viewerId 以 hashLogId 短 hash 記錄，不留明文。
            const attempts = (summaryRefreshFailureCounts.get(viewerId) ?? 0) + 1;
            if (attempts < SUMMARY_REFRESH_MAX_ATTEMPTS) {
              summaryRefreshFailureCounts.set(viewerId, attempts);
              pendingSummaryRefreshViewerIds.add(viewerId);
              logger.warn(
                "Jobs",
                `刷新 viewer summary 失敗（第 ${attempts}/${SUMMARY_REFRESH_MAX_ATTEMPTS} 次，稍後重試）: viewer=${hashLogId(viewerId)}`,
                error
              );
            } else {
              summaryRefreshFailureCounts.delete(viewerId);
              completedSummaryViewerAt.set(viewerId, Date.now());
              completedSinceWriteSummaryViewerIds.set(viewerId, Date.now());
              // Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
              // 避免 Map 無限長且每次 persist 全量序列化
              while (completedSinceWriteSummaryViewerIds.size > 10000) {
                const oldest = completedSinceWriteSummaryViewerIds.keys().next().value;
                if (!oldest) break;
                completedSinceWriteSummaryViewerIds.delete(oldest);
              }
              adoptedSummaryViewerAddedAt.delete(viewerId);
              logger.warn(
                "Jobs",
                `刷新 viewer summary 失敗，已達嘗試上限 ${SUMMARY_REFRESH_MAX_ATTEMPTS} 次，放棄: viewer=${hashLogId(viewerId)}`,
                error
              );
            }
          } finally {
            inFlightSummaryRefreshViewerIds.delete(viewerId);
          }
        })
      )
    );
  }

  await persistMaintenanceState();
}

function scheduleSummaryFlushTimer(): void {
  if (summaryRefreshTimer) {
    return;
  }
  summaryRefreshTimer = setTimeout(() => {
    summaryRefreshTimer = null;
    void flushPendingSummaryRefreshes().catch((err) =>
      logger.warn("Jobs", "flushPendingSummaryRefreshes failed in timer callback", err)
    );
  }, SUMMARY_REFRESH_DEBOUNCE_MS);
  summaryRefreshTimer.unref?.();
}

function scheduleSummaryRefresh(viewerId: string): void {
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn("Jobs", "ensureMaintenanceStateLoaded failed in scheduleSummaryRefresh", err)
  );
  adoptedSummaryViewerAddedAt.delete(viewerId);
  pendingSummaryRefreshViewerIds.add(viewerId);
  void persistMaintenanceState().catch((err) =>
    logger.warn("Jobs", "persistMaintenanceState failed in scheduleSummaryRefresh", err)
  );

  scheduleSummaryFlushTimer();
}

/**
 * 讓其他 job（lifetime stats）把摘要刷新失敗的 viewer 交給
 * 這裡的 pending 佇列重試（沿用 debounce、嘗試上限與關機持久化）。
 */
export function queueViewerSummaryRefresh(viewerId: string): void {
  scheduleSummaryRefresh(viewerId);
}

async function flushLiveStatusRefresh(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  if (isLiveStatusRefreshing) {
    return;
  }

  isLiveStatusRefreshing = true;
  liveStatusRefreshPendingFlag = false;
  liveStatusClearedAt = Date.now();
  try {
    const { updateLiveStatusFn } = await import("./update-live-status.job");
    await updateLiveStatusFn();
    logger.info("Jobs", "✅ 已批次觸發開台狀態更新");
  } catch (error) {
    logger.warn("Jobs", "批次開台狀態更新失敗（不影響主流程）", error);
  } finally {
    isLiveStatusRefreshing = false;
    // 刷新期間又有新變動（pending flag 被重新設起、timer 已提前返回）時
    // 重排一次，不等每分鐘 cron 或重啟才接手
    if (liveStatusRefreshPendingFlag) {
      scheduleLiveStatusRefresh();
    }
    await persistMaintenanceState();
  }
}

function scheduleLiveStatusRefresh(): void {
  liveStatusRefreshPendingFlag = true;
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn("Jobs", "ensureMaintenanceStateLoaded failed in scheduleLiveStatusRefresh", err)
  );

  if (liveStatusRefreshTimer) {
    return;
  }

  void persistMaintenanceState().catch((err) =>
    logger.warn("Jobs", "persistMaintenanceState failed in scheduleLiveStatusRefresh", err)
  );

  liveStatusRefreshTimer = setTimeout(() => {
    liveStatusRefreshTimer = null;
    void flushLiveStatusRefresh().catch((err) =>
      logger.warn("Jobs", "flushLiveStatusRefresh failed in timer callback", err)
    );
  }, LIVE_STATUS_REFRESH_DEBOUNCE_MS);

  liveStatusRefreshTimer.unref?.();
}

/**
 * 關機路徑（stopAllJobs 呼叫）：只持久化待辦狀態，不執行刷新。
 * 舊寫法無條件跑完整輪 live-status 更新（Helix+DB+WS）
 * 與 summary 刷新，和 shutdown 排水搶連線池且不受期限控管，每次部署
 * 都多打一輪並在半途被砍。待辦寫入 state，下次啟動由
 * ensureMaintenanceStateLoaded 接手（summary 集合、liveStatus pending）。
 */
export async function flushPendingFollowSyncMaintenance(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  if (summaryRefreshTimer) {
    clearTimeout(summaryRefreshTimer);
    summaryRefreshTimer = null;
  }

  if (liveStatusRefreshTimer) {
    clearTimeout(liveStatusRefreshTimer);
    liveStatusRefreshTimer = null;
    liveStatusRefreshPendingFlag = true;
  }

  await persistMaintenanceState();
}

// 測試用，驗證摘要刷新失敗重試與關機時進行中 id 的持久化。
export const __followSyncMaintenanceTestables = {
  flushPendingSummaryRefreshes,
  pendingSummaryRefreshViewerIds,
  inFlightSummaryRefreshViewerIds,
  hasSummaryRefreshTimer: (): boolean => summaryRefreshTimer !== null,
};

export function initializeFollowSyncMaintenance(): void {
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn(
      "Jobs",
      "ensureMaintenanceStateLoaded failed in initializeFollowSyncMaintenance",
      err
    )
  );
}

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

export class SyncUserFollowsJob {
  private isRunning = false;

  private async withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
    return retryDatabaseOperation(operation, DB_RETRY_OPTIONS);
  }

  /**
   * 啟動 Cron Job
   */
  private scheduledTask: ScheduledTask | null = null;

  /** 停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    this.scheduledTask?.stop();
    this.scheduledTask?.destroy?.();
    this.scheduledTask = null;
  }

  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info("Jobs", `📋 Sync User Follows Job 已排程: ${SYNC_FOLLOWS_CRON}`);

    this.scheduledTask = cron.schedule(SYNC_FOLLOWS_CRON, async () => {
      if (DB_JITTER_MAX_MS > 0) {
        const jitterMs = Math.floor(Math.random() * DB_JITTER_MAX_MS);
        if (jitterMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, jitterMs));
        }
      }
      await this.execute();
    });
    return this.scheduledTask;
  }

  /**
   * 執行追蹤名單同步
   */
  async execute(): Promise<SyncUserFollowsResult> {
    if (this.isRunning) {
      logger.debug("Jobs", "Sync User Follows Job 正在執行中，跳過...");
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

    this.isRunning = true;
    const startTime = Date.now();
    logger.debug("Jobs", "開始同步使用者追蹤名單...");

    if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
      logger.warn("Jobs", "Sync User Follows Job 暫停中（circuit breaker），跳過本輪");
      this.isRunning = false;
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

    const result: SyncUserFollowsResult = {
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

    try {
      // 1. 獲取所有有 user:read:follows 權限的使用者
      const usersWithFollowScope = await this.getUsersWithFollowScope();
      logger.debug("Jobs", `找到 ${usersWithFollowScope.length} 個有追蹤權限的使用者`);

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
                const userResult = await this.syncUserFollows(user);
                return {
                  success: true,
                  followStatus: userResult.followStatus,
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
            if (taskResult.followStatus === "error") {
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

      // 3. 清理不再被追蹤的 external 頻道
      result.channelsDeactivated = await this.cleanupUnfollowedChannels();

      // 4. 獲取目前監控中的頻道總數
      result.totalMonitoredChannels = await this.getMonitoredChannelCount();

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

      // VU（ERR-2）：業務成敗記 job-status（以前 usersFailed>0 也只記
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
      const streamerTokens = await this.withDbRetry(() =>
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
        })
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
        })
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
  private async syncUserFollows(user: {
    id: string;
    twitchUserId: string;
    userType: AccountTypeValue;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    tokenId: string;
  }): Promise<{
    channelsCreated: number;
    followsCreated: number;
    followsRemoved: number;
    followStatus: FollowedChannelsStatus;
  }> {
    const decryptedAccessToken = decryptToken(user.accessToken);
    const decryptedRefreshToken = user.refreshToken ? decryptToken(user.refreshToken) : "";

    const result = await syncFollowsForOwner({
      ownerId: user.id,
      ownerType: user.userType,
      twitchUserId: user.twitchUserId,
      // 函式形式：核心先讀完 DB 既有追蹤才抓 Twitch（OJ 順序）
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
    });

    return {
      channelsCreated: result.channelsCreated,
      followsCreated: result.followsCreated,
      followsRemoved: result.followsRemoved,
      followStatus: result.followStatus,
    };
  }

  /**
   * 清理不再被任何使用者追蹤的外部頻道
   */
  private async cleanupUnfollowedChannels(): Promise<number> {
    // 找出所有 source="external" 且沒有 UserFollow 關聯的頻道
    const orphanedChannels = await this.withDbRetry(() =>
      prisma.channel.findMany({
        where: {
          source: ChannelSource.EXTERNAL,
          isMonitored: true,
          userFollows: { none: {} },
        },
        select: { id: true, streamerId: true },
      })
    );

    if (orphanedChannels.length === 0) {
      return 0;
    }

    // 使用 updateMany 批次更新（修復 N+1 問題）
    const orphanedIds = orphanedChannels.map((c: { id: string }) => c.id);
    // DS 移除列表請求的 Helix 校正後，停止監控的頻道不會再被
    // stream-status job 掃到，isLive 會永遠停在 true。停用時一併重設直播快取欄位，
    // 並在同一 transaction 關閉仍開著的 session（只關本次真的被停用的頻道）。
    const updated = await this.withDbRetry(() =>
      prisma.$transaction(async (tx: TransactionClient) => {
        const result = await tx.channel.updateMany({
          where: {
            id: { in: orphanedIds },
            source: ChannelSource.EXTERNAL,
            isMonitored: true,
            userFollows: { none: {} },
          },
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
          // 關閉 session 時以 stream_metrics（stream-session-avg）
          // 真平均覆寫 EMA 近似值；沒有 metrics 時保留原 avgViewers。
          await tx.$executeRaw(Prisma.sql`
            UPDATE stream_sessions
            SET "endedAt" = GREATEST(NOW(), "startedAt"),
              "durationSeconds" = GREATEST(
                0, FLOOR(EXTRACT(EPOCH FROM (NOW() - "startedAt")))
              )::integer,
              "avgViewers" = COALESCE(
                (
                  SELECT ROUND(AVG(m."viewerCount"))::integer
                  FROM stream_metrics m
                  WHERE m."streamSessionId" = stream_sessions.id
                ),
                "avgViewers"
              ),
              "updatedAt" = NOW()
            WHERE "endedAt" IS NULL
              AND "channelId" IN (
                SELECT id FROM channels
                WHERE id IN (${Prisma.join(orphanedIds)})
                  AND "isMonitored" = false
              )
          `);
        }
        return result;
      })
    );

    logger.info("Jobs", `🧹 停用 ${updated.count} 個無人追蹤的外部頻道`);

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
   * 獲取目前監控中的頻道總數
   */
  private async getMonitoredChannelCount(): Promise<number> {
    const count = await this.withDbRetry(() =>
      prisma.channel.count({
        where: { isMonitored: true },
      })
    );
    return count;
  }
}

// 匯出單例
export const syncUserFollowsJob = new SyncUserFollowsJob();

/**
 * 為單一使用者觸發追蹤名單同步（登入時使用，薄包裝：核心在
 * follow-sync.service；登入版用靜態 access token，另排開台狀態刷新）
 * @param viewerId - Viewer ID
 * @param accessToken - 使用者的 Twitch Access Token (已解密)
 */
export async function triggerFollowSyncForUser(
  viewerId: string,
  accessToken: string
): Promise<void> {
  try {
    // info log 不帶 viewerId，只記事件
    logger.info("Jobs", "🔄 登入後同步使用者追蹤名單");

    const viewer = await retryDatabaseOperation(
      () =>
        prisma.viewer.findUnique({
          where: { id: viewerId },
          select: { twitchUserId: true },
        }),
      DB_RETRY_OPTIONS
    );

    if (!viewer) {
      // viewerId 以 hashLogId 短 hash 記錄
      logger.warn("Jobs", `找不到 Viewer: viewer=${hashLogId(viewerId)}`);
      return;
    }

    const result = await syncFollowsForOwner({
      ownerId: viewerId,
      ownerType: AccountType.VIEWER,
      twitchUserId: viewer.twitchUserId,
      // 函式形式：核心先讀完 DB 既有追蹤才抓 Twitch（OJ 順序）；
      // 抓取統一 getFollowedChannels（上限 2000，同 cron 版）
      fetchFollows: () => twurpleHelixService.getFollowedChannels(viewer.twitchUserId, accessToken),
      onFollowsWritten: () => scheduleSummaryRefresh(viewerId),
    });

    logger.info("Jobs", `📋 從 Twitch 取得 ${result.fetchedCount} 個追蹤頻道`);

    if (result.ownerIneligible) {
      // 已刪除/匿名化：核心已停止且未排摘要刷新，開台刷新也不必排
      return;
    }

    if (result.followStatus !== "complete") {
      logger.info(
        "Jobs",
        `✅ 追蹤同步完成（清單不完整，未刪除）: 新增 ${result.followsCreated}, 移除 0`
      );
    } else {
      logger.info(
        "Jobs",
        `✅ 追蹤同步完成: 新增 ${result.followsCreated}, 移除 ${result.followsRemoved}`
      );
    }

    // 延遲合併觸發開台狀態更新，避免大量登入造成重複壓力
    scheduleLiveStatusRefresh();
  } catch (error) {
    logger.error("Jobs", "追蹤同步失敗", error);
    throw error;
  }
}
