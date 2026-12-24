/**
 * Sync User Follows Job
 * 定時同步使用者的 Twitch 追蹤名單 (使用 Twurple)
 *
 * Story 3.6: 使用者追蹤頻道與全域監控
 */

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { randomUUID } from "crypto";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import path from "path";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import {
  twurpleHelixService,
  type FollowedChannel,
  type FollowedChannelsStatus,
} from "../services/twitch-helix.service";
import { hashLogId } from "../utils/log-hash";
import { lockFollowOwnerEligible } from "../utils/viewer-eligibility";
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
import { importPLimit } from "../utils/esm-import";
import { isRedisEnabled, redisGetJsonRaw, redisMergeFollowSyncState } from "../utils/redis-client";
import { refreshViewerChannelSummaryForViewer } from "../modules/viewer/viewer.service";
import { twurpleEventSubService } from "../services/twurple-eventsub.service";

// 類型定義
type TransactionClient = Prisma.TransactionClient;

interface ExistingFollow {
  id: string;
  followedAt: Date;
  channel: { twitchChannelId: string };
}

interface ExistingChannel {
  id: string;
  twitchChannelId: string;
  isMonitored: boolean;
  streamerId: string | null;
}

interface ExistingStreamer {
  id: string;
  twitchUserId: string;
  avatarUrl?: string | null;
}

interface TwitchUserProfile {
  id: string;
  displayName: string;
  profileImageUrl: string;
}

type StreamerProfileRecord = {
  twitchUserId: string;
  displayName: string;
  avatarUrl: string;
};

type FollowedChannelRecord = {
  broadcasterId: string;
  broadcasterLogin: string;
  followedAt: Date;
};

const FOLLOW_LOOKUP_CHUNK_SIZE = 200;

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) {
    return [];
  }

  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchTwitchUserProfileMapByIds(
  twitchUserIds: string[]
): Promise<Map<string, TwitchUserProfile>> {
  if (twitchUserIds.length === 0) {
    return new Map();
  }

  const users = await twurpleHelixService.getUsersByIds(twitchUserIds);
  return new Map(
    users.map((user) => [
      user.id,
      {
        id: user.id,
        displayName: user.displayName,
        profileImageUrl: user.profileImageUrl,
      },
    ])
  );
}

async function backfillExistingStreamerProfiles(
  streamers: Array<{ id: string; twitchUserId: string }>
): Promise<number> {
  if (streamers.length === 0) {
    return 0;
  }

  const userMap = await fetchTwitchUserProfileMapByIds(streamers.map((s) => s.twitchUserId));
  const updates: Array<{ id: string; displayName: string; avatarUrl: string }> = [];
  for (const streamer of streamers) {
    const profile = userMap.get(streamer.twitchUserId);
    if (!profile) {
      continue;
    }

    updates.push({
      id: streamer.id,
      displayName: profile.displayName,
      avatarUrl: profile.profileImageUrl,
    });
  }

  const UPDATE_BATCH_SIZE = 200;
  for (let i = 0; i < updates.length; i += UPDATE_BATCH_SIZE) {
    const batch = updates.slice(i, i + UPDATE_BATCH_SIZE);
    await Promise.all(
      batch.map((update) =>
        prisma.streamer.update({
          where: { id: update.id },
          data: {
            displayName: update.displayName,
            avatarUrl: update.avatarUrl,
          },
        })
      )
    );
  }

  return updates.length;
}

function hydrateStreamerProfileRecords(
  records: Iterable<StreamerProfileRecord>,
  profileMap: Map<string, TwitchUserProfile>
): number {
  let hydratedCount = 0;

  for (const record of records) {
    const profile = profileMap.get(record.twitchUserId);
    if (!profile) {
      continue;
    }

    record.displayName = profile.displayName;
    record.avatarUrl = profile.profileImageUrl;
    hydratedCount += 1;
  }

  return hydratedCount;
}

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
const DB_RETRY_OPTIONS = {
  maxRetries: 4,
  initialDelayMs: 400,
  maxDelayMs: 6000,
  backoffMultiplier: 2,
  jitterMs: 300,
};
const SUMMARY_REFRESH_DEBOUNCE_MS = Number(process.env.SUMMARY_REFRESH_DEBOUNCE_MS || 30000);
const SUMMARY_REFRESH_BATCH_SIZE = Number(process.env.SUMMARY_REFRESH_BATCH_SIZE || 50);
const SUMMARY_REFRESH_CONCURRENCY = Number(process.env.SUMMARY_REFRESH_CONCURRENCY || 4);
const LIVE_STATUS_REFRESH_DEBOUNCE_MS = Number(
  process.env.LIVE_STATUS_REFRESH_DEBOUNCE_MS || 20000
);
// NG：部署重建容器會丟棄容器內 tmp；正式環境以 FOLLOW_SYNC_STATE_PATH
// 指向 volume 掛載路徑（見 deploy/vps/README.md），未設才用 cwd/tmp
const FOLLOW_SYNC_MAINTENANCE_STATE_PATH =
  process.env.FOLLOW_SYNC_STATE_PATH ||
  path.join(process.cwd(), "tmp", "follow-sync-maintenance-state.json");
const FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY = "jobs:follow-sync:maintenance-state";
const FOLLOW_SYNC_MAINTENANCE_STATE_TTL_SECONDS = 24 * 60 * 60;

// 第 6 輪審查 CC：單一 viewer 摘要刷新失敗的最多嘗試次數（含第一次）。
const SUMMARY_REFRESH_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.SUMMARY_REFRESH_MAX_ATTEMPTS || 3) || 3
);

const pendingSummaryRefreshViewerIds = new Set<string>();
// 第 6 輪審查 CC：已從 pending 取出、正在刷新的 viewer。持久化時與 pending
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
// NL：本實例上次寫出的 payload 快照，只採用遠端新增的 id
// NM：本實例完成時間，遠端快照比完成舊的 id 不再採用（防多實例乒乓）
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

      // 第 6 輪審查 BI：關機存下的 summary 待辦重啟後要排 flush，
      // 否則要等之後別人的追蹤變動才會一起刷新，summary 一直是舊的。
      if (pendingSummaryRefreshViewerIds.size > 0) {
        scheduleSummaryFlushTimer();
      }
    } catch (error) {
      // NG：檔案不存在屬正常；其他錯誤（權限/損壞）要留 log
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
      // NN：Lua 原子合併，避免並發覆蓋其他實例的待刷新 id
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
    // 第 6 輪審查 NW：原子寫入（暫存檔 + rename）。直接 writeFile 時程序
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

// 第 6 輪審查 CT：flush in-flight 旗標，避免 timer 在上一輪尚未跑完時觸發第二輪重疊執行
let isSummaryRefreshFlushing = false;

async function flushPendingSummaryRefreshes(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  // 第 6 輪審查 CT：已有一輪在跑就直接返回；新加入的 pending 由進行中那輪結束時重排 timer。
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

  // 第 6 輪審查 CC：有失敗放回（或刷新期間新加入）的 viewer 時重排 timer；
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
            // QP：先 delete 再 set 更新插入序，上限淘汰不刪剛完成的項目
            completedSummaryViewerAt.delete(viewerId);
            completedSummaryViewerAt.set(viewerId, Date.now());
            completedSinceWriteSummaryViewerIds.delete(viewerId);
            completedSinceWriteSummaryViewerIds.set(viewerId, Date.now());
            // QM：Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
            // 避免 Map 無限長且每次 persist 全量序列化
            while (completedSinceWriteSummaryViewerIds.size > 10000) {
              const oldest = completedSinceWriteSummaryViewerIds.keys().next().value;
              if (!oldest) break;
              completedSinceWriteSummaryViewerIds.delete(oldest);
            }
            adoptedSummaryViewerAddedAt.delete(viewerId);
            if (completedSummaryViewerAt.size > 10000) {
              // NR：依插入順序從頭淘汰，避免每筆全掃
              for (const id of completedSummaryViewerAt.keys()) {
                if (completedSummaryViewerAt.size <= 10000) break;
                completedSummaryViewerAt.delete(id);
              }
            }
          } catch (error) {
            // 第 6 輪審查 CC：失敗不再直接丟掉，放回 pending 等下一輪重試，
            // 超過嘗試上限才放棄（避免永久失敗的 viewer 無限重排）。
            // 第 6 輪審查 DP：viewerId 以 hashLogId 短 hash 記錄，不留明文。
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
              // QM：Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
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
 * 第 6 輪審查 CK：讓其他 job（lifetime stats）把摘要刷新失敗的 viewer 交給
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
    // PW：刷新期間又有新變動（pending flag 被重新設起、timer 已提前返回）時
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
 * 第 6 輪審查 BG：舊寫法無條件跑完整輪 live-status 更新（Helix+DB+WS）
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

// 第 6 輪審查 CC：測試用，驗證摘要刷新失敗重試與關機時進行中 id 的持久化。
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

  /** 第 4 輪審查 AB：停止排程（優雅關機用）；不等待執行中的那一輪。 */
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
                // 第 6 輪審查 DP：twitchUserId 以 hashLogId 短 hash 記錄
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

      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);

      return result;
    } catch (error) {
      result.executionTimeMs = Date.now() - startTime;
      logger.error("Jobs", "❌ Sync User Follows Job 執行失敗", error);
      recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
      result.usersFailed += 1;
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
      userType: "streamer" | "viewer";
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      tokenId: string;
    }>
  > {
    const users: Array<{
      id: string;
      twitchUserId: string;
      userType: "streamer" | "viewer";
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
            ownerType: "streamer",
            streamerId: { not: null },
            // 第 5 輪審查 AQ：失效 token 不要每小時拿去打 Twitch
            status: "active",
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
          const userType = token.viewerId ? "viewer" : "streamer";

          users.push({
            id: userId,
            twitchUserId: token.streamer.twitchUserId,
            userType: userType as "streamer" | "viewer",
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
            ownerType: "viewer",
            viewerId: { not: null },
            status: "active",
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
            userType: "viewer",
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
   * 同步單一使用者的追蹤名單
   */
  private async syncUserFollows(user: {
    id: string;
    twitchUserId: string;
    userType: "streamer" | "viewer";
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
    const result = {
      channelsCreated: 0,
      followsCreated: 0,
      followsRemoved: 0,
      followStatus: "complete" as FollowedChannelsStatus,
    };

    // 第 6 輪審查 OJ：先讀 DB 既有追蹤再抓 Twitch（比照登入路徑）。
    // 原順序先抓 Twitch（多頁耗時）再讀 DB：抓取期間登入同步新寫入的
    // 追蹤會被讀進 existing、又不在舊名單裡，差異刪除把剛追蹤的刪掉。
    // 先讀 DB 後，期間新寫入者不在 existing、不會被刪；插入走
    // ON CONFLICT DO NOTHING 重複無害。
    // 1. 獲取目前資料庫中的追蹤記錄（只 select 需要的欄位以減少記憶體）
    const existingFollows = await this.withDbRetry(() =>
      prisma.userFollow.findMany({
        where: { userId: user.id },
        select: {
          id: true,
          followedAt: true,
          channel: { select: { twitchChannelId: true } },
        },
      })
    );

    // 2. 從 Twitch 獲取追蹤名單 (使用完整 Token 資訊以支援自動刷新)
    const decryptedAccessToken = decryptToken(user.accessToken);
    const decryptedRefreshToken = user.refreshToken ? decryptToken(user.refreshToken) : "";

    // 使用 tokenInfo 參數以支援 Token 自動刷新
    const { items: rawFollowedChannels, status: followStatus } =
      await twurpleHelixService.getFollowedChannels(
        user.twitchUserId,
        undefined, // 不使用舊的 userAccessToken 參數
        {
          accessToken: decryptedAccessToken,
          refreshToken: decryptedRefreshToken,
          expiresAt: user.expiresAt,
          tokenId: user.tokenId,
        }
      );
    result.followStatus = followStatus;
    // 第 6 輪審查 BF：Twitch 分頁可能回傳重複 broadcaster，後續批次
    // INSERT ... ON CONFLICT 同一 statement 影響同一列兩次會整批失敗。
    const followedChannels = Array.from(
      new Map(rawFollowedChannels.map((f) => [f.broadcasterId, f])).values()
    );

    const existingFollowMap = new Map(
      existingFollows.map((f: ExistingFollow) => [f.channel.twitchChannelId, f])
    );

    // 3. 批量獲取現有資料（消除 N+1 查詢）
    const broadcasterIds = Array.from(new Set(followedChannels.map((f) => f.broadcasterId)));
    const existingChannelMap = new Map<string, ExistingChannel>();
    const existingStreamerMap = new Map<string, ExistingStreamer>();
    const existingStreamers: ExistingStreamer[] = [];

    for (const idChunk of chunkArray(broadcasterIds, FOLLOW_LOOKUP_CHUNK_SIZE)) {
      const [channelChunk, streamerChunk] = await Promise.all([
        this.withDbRetry(() =>
          prisma.channel.findMany({
            where: { twitchChannelId: { in: idChunk } },
            select: {
              id: true,
              twitchChannelId: true,
              isMonitored: true,
              streamerId: true,
            },
          })
        ),
        this.withDbRetry(() =>
          prisma.streamer.findMany({
            where: { twitchUserId: { in: idChunk } },
            select: { id: true, twitchUserId: true, avatarUrl: true },
          })
        ),
      ]);

      for (const channel of channelChunk as ExistingChannel[]) {
        existingChannelMap.set(channel.twitchChannelId, channel);
      }

      for (const streamer of streamerChunk as ExistingStreamer[]) {
        existingStreamers.push(streamer);
        existingStreamerMap.set(streamer.twitchUserId, streamer);
      }
    }

    // 4. 找出需要更新頭貼的現有 Streamers
    const streamersNeedingUpdate: ExistingStreamer[] = [];
    for (const streamer of existingStreamers) {
      if (!streamer.avatarUrl || streamer.avatarUrl === "") {
        streamersNeedingUpdate.push(streamer);
      }
    }

    // 5. 批量抓取需要更新的 Streamers 資料
    if (streamersNeedingUpdate.length > 0) {
      try {
        const updatedCount = await backfillExistingStreamerProfiles(streamersNeedingUpdate);
        logger.info(
          "SyncFollows",
          `已更新 ${updatedCount}/${streamersNeedingUpdate.length} 個現有 Streamer 的頭貼和名稱`
        );
      } catch (error) {
        logger.warn("SyncFollows", "更新現有 Streamer 資料失敗", error);
      }
    }

    // 6. 準備批量操作資料
    const streamersToUpsert: Array<{
      twitchUserId: string;
      displayName: string;
      avatarUrl: string;
    }> = [];
    const channelsToCreate: Array<{
      twitchChannelId: string;
      channelName: string;
      channelUrl: string;
      broadcasterLogin: string;
    }> = [];
    const channelsToUpdate: string[] = [];
    const newFollowedChannels: FollowedChannel[] = [];
    const existingFollowDateUpdates: FollowedChannel[] = [];

    for (const follow of followedChannels) {
      const existingFollow = existingFollowMap.get(follow.broadcasterId);

      if (existingFollow) {
        existingFollowMap.delete(follow.broadcasterId);
        // 第 6 輪審查 TP：日期沒變就不 upsert，避免每小時鎖全部既有追蹤列
        if (existingFollow.followedAt?.getTime() !== follow.followedAt.getTime()) {
          existingFollowDateUpdates.push(follow);
        }
        // 第 5 輪審查 AQ：cleanup 競態可能把仍被追蹤的頻道設成
        // isMonitored=false，cron 路徑原本只在新 follow 時恢復，頻道會
        // 永久不被監控。既有 follow 也要恢復。
        const channel = existingChannelMap.get(follow.broadcasterId);
        if (channel && !channel.isMonitored) {
          channelsToUpdate.push(channel.id);
        }
      } else {
        newFollowedChannels.push(follow);
        const channel = existingChannelMap.get(follow.broadcasterId);

        if (!channel) {
          if (!existingStreamerMap.has(follow.broadcasterId)) {
            streamersToUpsert.push({
              twitchUserId: follow.broadcasterId,
              displayName: follow.broadcasterLogin,
              avatarUrl: "",
            });
          }

          channelsToCreate.push({
            twitchChannelId: follow.broadcasterId,
            channelName: follow.broadcasterLogin,
            channelUrl: `https://www.twitch.tv/${follow.broadcasterLogin}`,
            broadcasterLogin: follow.broadcasterLogin,
          });
        } else if (!channel.isMonitored) {
          channelsToUpdate.push(channel.id);
        }
      }
    }

    // 7. 批量抓取新 Streamer 的完整資料（頭貼、顯示名稱）
    if (streamersToUpsert.length > 0) {
      try {
        const twitchIds = streamersToUpsert.map((s) => s.twitchUserId);
        const userMap = await fetchTwitchUserProfileMapByIds(twitchIds);
        const hydratedCount = hydrateStreamerProfileRecords(streamersToUpsert, userMap);

        logger.info(
          "SyncFollows",
          `已抓取 ${hydratedCount}/${twitchIds.length} 個新 Streamer 的完整資料`
        );
      } catch (error) {
        logger.warn("SyncFollows", "抓取 Streamer 資料失敗，使用預設值", error);
      }
    }

    // 8. 批量執行資料庫操作
    await this.withDbRetry(() =>
      prisma.$transaction(async (tx: TransactionClient) => {
        const now = new Date();

        if (streamersToUpsert.length > 0) {
          const streamerRows = streamersToUpsert.map(
            (streamerData) =>
              Prisma.sql`(${randomUUID()}::text, ${streamerData.twitchUserId}::text, ${streamerData.displayName}::text, ${streamerData.avatarUrl}::text, ${now}::timestamptz)`
          );

          await tx.$executeRaw(
            Prisma.sql`
            INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
            VALUES ${Prisma.join(streamerRows)}
            ON CONFLICT("twitchUserId") DO UPDATE SET
              "displayName" = excluded."displayName",
              "avatarUrl" = excluded."avatarUrl",
              "updatedAt" = excluded."updatedAt"
          `
          );

          const upsertedStreamers = await tx.streamer.findMany({
            where: {
              twitchUserId: {
                in: streamersToUpsert.map((streamerData) => streamerData.twitchUserId),
              },
            },
            select: {
              id: true,
              twitchUserId: true,
            },
          });

          for (const upserted of upsertedStreamers) {
            existingStreamerMap.set(upserted.twitchUserId, upserted);
          }
        }

        if (channelsToCreate.length > 0) {
          const channelRows: ReturnType<typeof Prisma.sql>[] = [];
          for (const channelData of channelsToCreate) {
            const streamer = existingStreamerMap.get(channelData.twitchChannelId);
            if (!streamer) {
              continue;
            }

            channelRows.push(
              Prisma.sql`(${randomUUID()}::text, ${channelData.twitchChannelId}::text, ${channelData.channelName}::text, ${channelData.channelUrl}::text, ${streamer.id}::text, ${"external"}::text, ${true}::boolean, ${now}::timestamptz)`
            );
          }

          if (channelRows.length > 0) {
            await tx.$executeRaw(
              Prisma.sql`
              INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId", source, "isMonitored", "updatedAt")
              VALUES ${Prisma.join(channelRows)}
              ON CONFLICT("twitchChannelId") DO UPDATE SET
                "channelName" = excluded."channelName",
                "channelUrl" = excluded."channelUrl",
                "streamerId" = excluded."streamerId",
                "isMonitored" = true,
                -- 第 6 輪審查 EO：由停用轉為重新啟用時重設直播快取（SET 內引用的是舊列值）
                -- 第 6 輪審查 ET：lastLiveCheckAt / currentViewerCount 一併重設，
                -- 停用頻道的這兩欄不保證已被清空（舊資料、輪詢/EventSub 無條件寫回）。
                "isLive" = CASE WHEN channels."isMonitored" THEN channels."isLive" ELSE false END,
                "currentViewerCount" = CASE WHEN channels."isMonitored"
                  THEN channels."currentViewerCount" ELSE 0 END,
                "currentStreamStartedAt" = CASE WHEN channels."isMonitored"
                  THEN channels."currentStreamStartedAt" ELSE NULL END,
                "lastLiveCheckAt" = CASE WHEN channels."isMonitored"
                  THEN channels."lastLiveCheckAt" ELSE NULL END,
                "updatedAt" = excluded."updatedAt"
            `
            );

            const upsertedChannels = await tx.channel.findMany({
              where: {
                twitchChannelId: {
                  in: channelsToCreate.map((channelData) => channelData.twitchChannelId),
                },
              },
              select: {
                id: true,
                twitchChannelId: true,
                isMonitored: true,
                streamerId: true,
              },
            });

            for (const channel of upsertedChannels) {
              existingChannelMap.set(channel.twitchChannelId, channel);
            }

            result.channelsCreated += channelRows.length;
          }
        }

        if (channelsToUpdate.length > 0) {
          // 第 6 輪審查 EC：重新啟用時清空 lastLiveCheckAt，讓 update-live-status
          // 下一輪就查（首次發現只寫 DB，不推開台 toast）。
          // 第 6 輪審查 EO：一併重設直播快取，萬一停用期間被寫成殭屍 isLive=true，
          // 首查才不會被當成「下播」推播。
          await tx.channel.updateMany({
            // 第 6 輪審查 EV：只重設真的停用中的列，避免清掉剛被別的路徑
            // 啟用、正在開台的頻道直播快取（先讀後寫競態）
            where: { id: { in: channelsToUpdate }, isMonitored: false },
            data: {
              isMonitored: true,
              lastLiveCheckAt: null,
              isLive: false,
              currentViewerCount: 0,
              currentStreamStartedAt: null,
            },
          });
        }
      })
    );

    // 6. 批量建立 UserFollow 記錄
    const followsToCreate: Array<{
      userId: string;
      userType: "streamer" | "viewer";
      channelId: string;
      followedAt: Date;
    }> = [];

    // SN：既有追蹤也 upsert，退追再追時 followedAt 更新
    for (const follow of [...newFollowedChannels, ...existingFollowDateUpdates]) {
      const channel = existingChannelMap.get(follow.broadcasterId);
      if (channel) {
        followsToCreate.push({
          userId: user.id,
          userType: user.userType,
          channelId: channel.id,
          followedAt: follow.followedAt,
        });
      }
    }

    // 使用原生 SQL 批次 upsert，降低 DB 寫入成本
    // 記憶體優化：每 100 筆為一批，讓 GC 有機會回收
    const UPSERT_BATCH_SIZE = 100;
    let ownerIneligible = false;
    for (let i = 0; i < followsToCreate.length; i += UPSERT_BATCH_SIZE) {
      const batch = followsToCreate.slice(i, i + UPSERT_BATCH_SIZE);

      try {
        // SO：DO UPDATE 同批重複 channelId 會 21000，先去重保留最後一筆
        const dedupedBatch = Array.from(new Map(batch.map((f) => [f.channelId, f])).values());
        const rows = dedupedBatch.map(
          (followData) =>
            Prisma.sql`(${randomUUID()}::text, ${followData.userId}::text, ${followData.userType}::text, ${
              followData.channelId
            }::text, ${followData.followedAt}::timestamptz)`
        );

        // 第 6 輪審查 EV：每批在 tx 內先 FOR SHARE 鎖追蹤擁有者列檢查資格
        // （M6 invariant），刪帳已 commit 就整批跳過，避免替匿名化使用者
        // 重建追蹤清單且永久殘留。retry 包整個 tx，不在 tx 內重試。
        const insertedCount = await retryDatabaseOperation(() =>
          prisma.$transaction(
            async (tx) => {
              const eligible = await lockFollowOwnerEligible(tx, user.id, user.userType);
              if (!eligible) {
                return null;
              }
              return tx.$executeRaw(
                Prisma.sql`
                  INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
                  VALUES ${Prisma.join(rows)}
                  ON CONFLICT("userId", "channelId") DO UPDATE
                    SET "followedAt" = excluded."followedAt"
                    WHERE user_follows."followedAt" IS DISTINCT FROM excluded."followedAt"
                `
              );
            },
            { maxWait: 6000, timeout: 15000 }
          )
        );

        if (insertedCount === null) {
          ownerIneligible = true;
          logger.debug(
            "Jobs",
            `使用者已刪除或匿名化，跳過追蹤寫入：user=${hashLogId(user.twitchUserId)}`
          );
          break;
        }
        result.followsCreated += Number(insertedCount);
      } catch (error) {
        logger.warn(
          "Jobs",
          `批次 upsert 失敗 (${i}/${followsToCreate.length}):`,
          error instanceof Error ? error.message : String(error)
        );
      }

      if (i + UPSERT_BATCH_SIZE < followsToCreate.length) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    // 7. 批量刪除不再追蹤的記錄
    // 只有追蹤清單完整時才能刪除：API 中途失敗或清單被截斷時，沒出現的頻道
    // 很可能只是沒抓到，刪掉會讓使用者失去追蹤、甚至停用該頻道的監控。
    // 不完整時只跳過刪除（已抓到的追蹤照常 upsert），留待下次同步再處理。
    if (followStatus !== "complete") {
      // 第 6 輪審查 DP：twitchUserId 以 hashLogId 短 hash 記錄
      logger.warn(
        "Jobs",
        `追蹤清單不完整（${followStatus}），跳過刪除步驟：user=${hashLogId(user.twitchUserId)}`
      );
      scheduleSummaryRefresh(user.id);
      return result;
    }
    // 第 6 輪審查 EV：擁有者已刪除/匿名化，後續刪除與摘要刷新都不必做
    if (ownerIneligible) {
      return result;
    }
    const followIdsToDelete = Array.from(existingFollowMap.values()).map(
      (f: ExistingFollow) => f.id
    );
    if (followIdsToDelete.length > 0) {
      await this.withDbRetry(() =>
        prisma.userFollow.deleteMany({
          where: { id: { in: followIdsToDelete } },
        })
      );
      result.followsRemoved = followIdsToDelete.length;
    }

    scheduleSummaryRefresh(user.id);

    return result;
  }

  /**
   * 清理不再被任何使用者追蹤的外部頻道
   */
  private async cleanupUnfollowedChannels(): Promise<number> {
    // 找出所有 source="external" 且沒有 UserFollow 關聯的頻道
    const orphanedChannels = await this.withDbRetry(() =>
      prisma.channel.findMany({
        where: {
          source: "external",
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
    // 第 6 輪審查 DX：DS 移除列表請求的 Helix 校正後，停止監控的頻道不會再被
    // stream-status job 掃到，isLive 會永遠停在 true。停用時一併重設直播快取欄位，
    // 並在同一 transaction 關閉仍開著的 session（只關本次真的被停用的頻道）。
    const updated = await this.withDbRetry(() =>
      prisma.$transaction(async (tx: TransactionClient) => {
        const result = await tx.channel.updateMany({
          where: {
            id: { in: orphanedIds },
            source: "external",
            isMonitored: true,
            userFollows: { none: {} },
          },
          data: {
            isMonitored: false,
            isLive: false,
            currentViewerCount: 0,
            currentStreamStartedAt: null,
            // 第 6 輪審查 EC：停用時一併清空，日後重新啟用（含 upsert 衝突路徑）時視為首查
            lastLiveCheckAt: null,
          },
        });
        if (result.count > 0) {
          // 第 6 輪審查 EB：比照 BM（stream-session-avg），關閉時以 stream_metrics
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
      // 第 6 輪審查 LT：停用改了 isLive 並關 session，失效追蹤列表與頻道快取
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
      // 第 6 輪審查 EO：停用後立即對帳 EventSub，取消已停用頻道的訂閱，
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

// Additional types for triggerFollowSyncForUser
interface TriggerExistingFollow {
  id: string;
  channel: { twitchChannelId: string };
}

interface TriggerExistingChannel {
  id: string;
  twitchChannelId: string;
  isMonitored: boolean;
  streamerId: string | null;
}

interface TriggerExistingStreamer {
  id: string;
  twitchUserId: string;
  avatarUrl?: string | null;
}

/**
 * 為單一使用者觸發追蹤名單同步（登入時使用）
 * 同步所有追蹤頻道，使用批次處理避免記憶體過載
 * @param viewerId - Viewer ID
 * @param accessToken - 使用者的 Twitch Access Token (已解密)
 */
export async function triggerFollowSyncForUser(
  viewerId: string,
  accessToken: string
): Promise<void> {
  try {
    // 第 6 輪審查 DP：info log 不帶 viewerId，只記事件
    logger.info("Jobs", "🔄 登入後同步使用者追蹤名單");

    // 獲取 Viewer 的 Twitch User ID
    const viewer = await retryDatabaseOperation(
      () =>
        prisma.viewer.findUnique({
          where: { id: viewerId },
          select: { twitchUserId: true },
        }),
      DB_RETRY_OPTIONS
    );

    if (!viewer) {
      // 第 6 輪審查 DP：viewerId 以 hashLogId 短 hash 記錄
      logger.warn("Jobs", `找不到 Viewer: viewer=${hashLogId(viewerId)}`);
      return;
    }

    // 獲取現有的追蹤記錄
    const existingFollows = await retryDatabaseOperation(
      () =>
        prisma.userFollow.findMany({
          where: {
            userId: viewerId,
            userType: "viewer",
          },
          select: {
            id: true,
            channel: { select: { twitchChannelId: true } },
          },
        }),
      DB_RETRY_OPTIONS
    );

    const existingFollowMap = new Map<string, TriggerExistingFollow>(
      existingFollows.map((f: TriggerExistingFollow) => [f.channel.twitchChannelId, f])
    );
    const existingChannelMap = new Map<string, TriggerExistingChannel>();
    const existingStreamerMap = new Map<
      string,
      TriggerExistingStreamer & { avatarUrl?: string | null }
    >();

    let created = 0;
    let removed = 0;

    const followsToUpsert: Array<{
      userId: string;
      userType: "viewer";
      channelId: string;
      followedAt: Date;
    }> = [];

    const flushFollowUpserts = async (): Promise<void> => {
      if (followsToUpsert.length === 0) {
        return;
      }

      // SO：同批重複 channelId 去重（DO UPDATE 21000）
      const rows = Array.from(new Map(followsToUpsert.map((f) => [f.channelId, f])).values()).map(
        (followData) =>
          Prisma.sql`(${randomUUID()}::text, ${followData.userId}::text, ${followData.userType}::text, ${
            followData.channelId
          }::text, ${followData.followedAt}::timestamptz)`
      );

      try {
        // 第 6 輪審查 EV：同 cron 路徑，tx 內 FOR SHARE 檢查 viewer 資格
        const insertedCount = await retryDatabaseOperation(
          () =>
            prisma.$transaction(
              async (tx) => {
                const eligible = await lockFollowOwnerEligible(tx, viewerId, "viewer");
                if (!eligible) {
                  return null;
                }
                return tx.$executeRaw(
                  Prisma.sql`
                    INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
                    VALUES ${Prisma.join(rows)}
                    ON CONFLICT("userId", "channelId") DO UPDATE
                    SET "followedAt" = excluded."followedAt"
                    WHERE user_follows."followedAt" IS DISTINCT FROM excluded."followedAt"
                  `
                );
              },
              { maxWait: 6000, timeout: 15000 }
            ),
          DB_RETRY_OPTIONS
        );

        if (insertedCount === null) {
          logger.debug("Jobs", `使用者已刪除或匿名化，跳過追蹤寫入：viewer=${hashLogId(viewerId)}`);
        } else {
          created += Number(insertedCount);
        }
      } catch (error) {
        logger.warn(
          "Jobs",
          `批次 upsert 失敗 (size=${followsToUpsert.length}):`,
          error instanceof Error ? error.message : String(error)
        );
      }

      followsToUpsert.length = 0;
    };

    const processFollowChunk = async (chunk: FollowedChannelRecord[]): Promise<void> => {
      if (chunk.length === 0) {
        return;
      }

      const broadcasterIds = Array.from(new Set(chunk.map((follow) => follow.broadcasterId)));
      const [channelChunk, streamerChunk] = await Promise.all([
        retryDatabaseOperation(
          () =>
            prisma.channel.findMany({
              where: { twitchChannelId: { in: broadcasterIds } },
              select: { id: true, twitchChannelId: true, isMonitored: true, streamerId: true },
            }),
          DB_RETRY_OPTIONS
        ),
        retryDatabaseOperation(
          () =>
            prisma.streamer.findMany({
              where: { twitchUserId: { in: broadcasterIds } },
              select: { id: true, twitchUserId: true, avatarUrl: true },
            }),
          DB_RETRY_OPTIONS
        ),
      ]);

      for (const channel of channelChunk as TriggerExistingChannel[]) {
        existingChannelMap.set(channel.twitchChannelId, channel);
      }

      const existingChunkStreamers = streamerChunk as Array<
        TriggerExistingStreamer & { avatarUrl?: string | null }
      >;
      const streamersNeedingUpdate = existingChunkStreamers.filter(
        (streamer) => !streamer.avatarUrl || streamer.avatarUrl === ""
      );

      if (streamersNeedingUpdate.length > 0) {
        try {
          const updatedCount = await backfillExistingStreamerProfiles(streamersNeedingUpdate);
          logger.info(
            "Jobs",
            `✅ 已更新 ${updatedCount}/${streamersNeedingUpdate.length} 個現有 Streamer 的頭貼和名稱`
          );
        } catch (error) {
          logger.warn("Jobs", "更新現有 Streamer 資料失敗", error);
        }
      }

      for (const streamer of existingChunkStreamers) {
        existingStreamerMap.set(streamer.twitchUserId, streamer);
      }

      const streamersToUpsert = new Map<string, StreamerProfileRecord>();
      const channelsToUpsert = new Map<
        string,
        { twitchChannelId: string; channelName: string; channelUrl: string }
      >();
      const channelIdsToEnable = new Set<string>();
      const newFollows: FollowedChannelRecord[] = [];

      for (const follow of chunk) {
        const existingFollow = existingFollowMap.get(follow.broadcasterId);
        if (existingFollow) {
          existingFollowMap.delete(follow.broadcasterId);
        }
        // SN：既有追蹤也 upsert 更新 followedAt
        newFollows.push(follow);

        const existingChannel = existingChannelMap.get(follow.broadcasterId);
        if (!existingChannel) {
          if (!existingStreamerMap.has(follow.broadcasterId)) {
            streamersToUpsert.set(follow.broadcasterId, {
              twitchUserId: follow.broadcasterId,
              displayName: follow.broadcasterLogin,
              avatarUrl: "",
            });
          }

          channelsToUpsert.set(follow.broadcasterId, {
            twitchChannelId: follow.broadcasterId,
            channelName: follow.broadcasterLogin,
            channelUrl: `https://www.twitch.tv/${follow.broadcasterLogin}`,
          });
        } else if (!existingChannel.isMonitored) {
          channelIdsToEnable.add(existingChannel.id);
        }
      }

      if (streamersToUpsert.size > 0) {
        try {
          const twitchIds = Array.from(streamersToUpsert.keys());
          const userMap = await fetchTwitchUserProfileMapByIds(twitchIds);
          const hydratedCount = hydrateStreamerProfileRecords(streamersToUpsert.values(), userMap);
          logger.info(
            "Jobs",
            `✅ 已抓取 ${hydratedCount}/${streamersToUpsert.size} 個新 Streamer 的完整資料`
          );
        } catch (error) {
          logger.warn("Jobs", "抓取新 Streamer 資料失敗，使用預設值", error);
        }
      }

      if (streamersToUpsert.size > 0 || channelsToUpsert.size > 0 || channelIdsToEnable.size > 0) {
        await retryDatabaseOperation(
          () =>
            prisma.$transaction(async (tx: TransactionClient) => {
              const now = new Date();

              if (streamersToUpsert.size > 0) {
                const streamerRows = [...streamersToUpsert.values()].map(
                  (streamer) =>
                    Prisma.sql`(${randomUUID()}::text, ${streamer.twitchUserId}::text, ${streamer.displayName}::text, ${
                      streamer.avatarUrl ?? null
                    }::text, ${now}::timestamptz)`
                );

                await tx.$executeRaw(
                  Prisma.sql`
                    INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
                    VALUES ${Prisma.join(streamerRows)}
                    ON CONFLICT("twitchUserId") DO UPDATE SET
                      "displayName" = excluded."displayName",
                      "avatarUrl" = excluded."avatarUrl",
                      "updatedAt" = excluded."updatedAt"
                  `
                );

                const upsertedStreamers = await tx.streamer.findMany({
                  where: { twitchUserId: { in: [...streamersToUpsert.keys()] } },
                  select: { id: true, twitchUserId: true, avatarUrl: true },
                });

                for (const streamer of upsertedStreamers) {
                  existingStreamerMap.set(streamer.twitchUserId, {
                    id: streamer.id,
                    twitchUserId: streamer.twitchUserId,
                    avatarUrl: streamer.avatarUrl,
                  });
                }
              }

              if (channelsToUpsert.size > 0) {
                const channelRows: ReturnType<typeof Prisma.sql>[] = [];
                for (const channelData of channelsToUpsert.values()) {
                  const streamerId =
                    existingStreamerMap.get(channelData.twitchChannelId)?.id ?? null;
                  if (!streamerId) {
                    logger.warn(
                      "Jobs",
                      `無法解析 streamerId for ${channelData.channelName}, 跳過此頻道`
                    );
                    continue;
                  }

                  channelRows.push(
                    Prisma.sql`(${randomUUID()}::text, ${channelData.twitchChannelId}::text, ${channelData.channelName}::text, ${
                      channelData.channelUrl ?? null
                    }::text, ${streamerId}::text, ${"external"}::text, ${true}::boolean, ${now}::timestamptz)`
                  );
                }

                if (channelRows.length > 0) {
                  await tx.$executeRaw(
                    Prisma.sql`
                      INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId", source, "isMonitored", "updatedAt")
                      VALUES ${Prisma.join(channelRows)}
                      ON CONFLICT("twitchChannelId") DO UPDATE SET
                        "channelName" = excluded."channelName",
                        "isMonitored" = true,
                        -- 第 6 輪審查 EO：由停用轉為重新啟用時重設直播快取（同上）
                        -- 第 6 輪審查 ET：lastLiveCheckAt / currentViewerCount 一併重設（同上）
                        "isLive" = CASE WHEN channels."isMonitored"
                          THEN channels."isLive" ELSE false END,
                        "currentViewerCount" = CASE WHEN channels."isMonitored"
                          THEN channels."currentViewerCount" ELSE 0 END,
                        "currentStreamStartedAt" = CASE WHEN channels."isMonitored"
                          THEN channels."currentStreamStartedAt" ELSE NULL END,
                        "lastLiveCheckAt" = CASE WHEN channels."isMonitored"
                          THEN channels."lastLiveCheckAt" ELSE NULL END,
                        "streamerId" = excluded."streamerId",
                        "updatedAt" = excluded."updatedAt"
                    `
                  );

                  const upsertedChannels = await tx.channel.findMany({
                    where: { twitchChannelId: { in: [...channelsToUpsert.keys()] } },
                    select: {
                      id: true,
                      twitchChannelId: true,
                      isMonitored: true,
                      streamerId: true,
                    },
                  });

                  for (const channel of upsertedChannels) {
                    existingChannelMap.set(channel.twitchChannelId, {
                      id: channel.id,
                      twitchChannelId: channel.twitchChannelId,
                      isMonitored: channel.isMonitored,
                      streamerId: channel.streamerId,
                    });
                  }
                }
              }

              if (channelIdsToEnable.size > 0) {
                // 第 6 輪審查 EC：重新啟用時清空 lastLiveCheckAt（同上）
                // 第 6 輪審查 EO：一併重設直播快取（同上）
                await tx.channel.updateMany({
                  // 第 6 輪審查 EV：同上，只重設真的停用中的列
                  where: { id: { in: Array.from(channelIdsToEnable) }, isMonitored: false },
                  data: {
                    isMonitored: true,
                    lastLiveCheckAt: null,
                    isLive: false,
                    currentViewerCount: 0,
                    currentStreamStartedAt: null,
                  },
                });
              }
            }),
          DB_RETRY_OPTIONS
        );
      }

      for (const follow of newFollows) {
        const channel = existingChannelMap.get(follow.broadcasterId);
        if (!channel) {
          logger.warn("Jobs", `找不到頻道 ${follow.broadcasterLogin}，跳過追蹤記錄建立`);
          continue;
        }

        followsToUpsert.push({
          userId: viewerId,
          userType: "viewer",
          channelId: channel.id,
          followedAt: follow.followedAt,
        });

        if (followsToUpsert.length >= 100) {
          await flushFollowUpserts();
        }
      }
    };

    let fetchedFollowCount = 0;
    let pendingChunk: FollowedChannelRecord[] = [];
    // 用 yield* 包裝拿 generator 的回傳值（完整性狀態）；中途 break 或 throw 時
    // 拿不到回傳值（yield* 回傳 undefined），followStatus 保持預設的 "error"，
    // 刪除一定會被跳過。
    let followStatus = "error" as FollowedChannelsStatus;
    const followIterator = twurpleHelixService.iterateFollowedChannels(
      viewer.twitchUserId,
      accessToken
    );
    async function* trackedFollows(): AsyncGenerator<FollowedChannel, void, void> {
      followStatus = (yield* followIterator) ?? "error";
    }

    for await (const follow of trackedFollows()) {
      pendingChunk.push({
        broadcasterId: follow.broadcasterId,
        broadcasterLogin: follow.broadcasterLogin,
        followedAt: follow.followedAt,
      });
      fetchedFollowCount += 1;

      if (pendingChunk.length >= FOLLOW_LOOKUP_CHUNK_SIZE) {
        const chunk = pendingChunk;
        pendingChunk = [];
        await processFollowChunk(chunk);
      }
    }

    if (pendingChunk.length > 0) {
      await processFollowChunk(pendingChunk);
    }

    await flushFollowUpserts();

    logger.info("Jobs", `📋 從 Twitch 取得 ${fetchedFollowCount} 個追蹤頻道`);

    // 批次刪除不再追蹤的記錄（修復 N+1 問題）
    // 只有清單完整時才能刪除；不完整時跳過（已抓到的追蹤照常保留），留待下次同步。
    if (followStatus !== "complete") {
      // 第 6 輪審查 DP：twitchUserId 以 hashLogId 短 hash 記錄
      logger.warn(
        "Jobs",
        `追蹤清單不完整（${followStatus}），跳過刪除步驟：user=${hashLogId(viewer.twitchUserId)}`
      );
      logger.info("Jobs", `✅ 追蹤同步完成（清單不完整，未刪除）: 新增 ${created}, 移除 0`);
      scheduleSummaryRefresh(viewerId);
      scheduleLiveStatusRefresh();
      return;
    }
    const oldFollowIds = Array.from(existingFollowMap.values()).map(
      (f: TriggerExistingFollow) => f.id
    );
    if (oldFollowIds.length > 0) {
      await retryDatabaseOperation(
        () =>
          prisma.userFollow.deleteMany({
            where: { id: { in: oldFollowIds } },
          }),
        DB_RETRY_OPTIONS
      );
      removed = oldFollowIds.length;
    }

    logger.info("Jobs", `✅ 追蹤同步完成: 新增 ${created}, 移除 ${removed}`);

    scheduleSummaryRefresh(viewerId);

    // 延遲合併觸發開台狀態更新，避免大量登入造成重複壓力
    scheduleLiveStatusRefresh();
  } catch (error) {
    logger.error("Jobs", "追蹤同步失敗", error);
    throw error;
  }
}
