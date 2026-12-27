import { Prisma } from "@prisma/client";

import { WriteGuardKeys } from "../constants";
import { prisma } from "../db/prisma";
import { isInfrastructureError } from "../utils/db-errors";
import { DELETED_CHANNEL_ID_PREFIX } from "../utils/deleted-channel";
import { retryDatabaseOperation } from "../utils/db-retry";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { memoryMonitor } from "../utils/memory-monitor";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import { BASE_API_BATCH_SIZE, CHANNEL_QUERY_BATCH_SIZE } from "./update-live-status-config";
import {
  monitoredChannelSelect,
  type ChangedChannelUpdate,
  type LiveChannelUpdate,
  type MergedChannelUpdate,
  type MonitoredChannelRow,
} from "./update-live-status.types";

export async function fetchMonitoredChannelBatch(
  cursorId?: string
): Promise<MonitoredChannelRow[]> {
  // 唯讀查詢在 retry 內層加逾時（TimeoutError 不屬 transient、
  // 不重試，也不留背景重試迴圈）；被放棄的讀取之後不會寫入。
  return retryDatabaseOperation(() =>
    withTimeout(
      prisma.channel.findMany({
        where: {
          twitchChannelId: { not: "" },
          NOT: { twitchChannelId: { startsWith: DELETED_CHANNEL_ID_PREFIX } },
          isMonitored: true,
          ...(cursorId ? { id: { gt: cursorId } } : {}),
        },
        select: monitoredChannelSelect,
        orderBy: { id: "asc" },
        take: CHANNEL_QUERY_BATCH_SIZE,
      }),
      API_TIMEOUT_MS.LONG,
      "fetchMonitoredChannelBatch timed out"
    )
  );
}

/**
 * 場景 1: 只更新檢查時間（無狀態變化）
 */
export async function updateChannelsCheckTimeOnly(
  checkUpdateCandidates: Array<{ id: string }>,
  now: Date,
  totalChannels: number
): Promise<void> {
  if (checkUpdateCandidates.length === 0) return;

  await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_CHECK_TIME, () =>
    retryDatabaseOperation(() =>
      prisma.channel.updateMany({
        where: {
          id: { in: checkUpdateCandidates.map((c) => c.id) },
          // cleanup 剛停用並清空的頻道不可被寫回檢查時間
          isMonitored: true,
        },
        data: {
          lastLiveCheckAt: now,
        },
      })
    )
  );

  logger.debug(
    "Jobs",
    `✅ 已更新 ${checkUpdateCandidates.length}/${totalChannels} 個頻道的檢查時間`
  );
}

/**
 * 合併狀態變更與 metadata 更新（純函式）。順序是 changed 在前、
 * live 在後：Map 插入序決定寫入序，記憶體超限時先犧牲純 metadata；
 * 後者覆寫 metadata，isLive 僅在 boolean 時覆寫——純 metadata 更新的
 * isLive 必須保持 undefined（SQL 收到 NULL），填 true 會蓋掉期間
 * EventSub 寫入的下播。
 */
export function mergeChannelUpdates(
  changedUpdates: Array<MergedChannelUpdate>,
  liveUpdates: Array<Omit<MergedChannelUpdate, "isLive">>
): MergedChannelUpdate[] {
  const mergedUpdatesByTwitchId = new Map<string, MergedChannelUpdate>();

  for (const update of [...changedUpdates, ...liveUpdates]) {
    const nextIsLive =
      typeof (update as { isLive?: unknown }).isLive === "boolean"
        ? ((update as { isLive?: boolean }).isLive ?? undefined)
        : undefined;

    const existing = mergedUpdatesByTwitchId.get(update.twitchId);

    if (!existing) {
      mergedUpdatesByTwitchId.set(
        update.twitchId,
        omitUndefined<MergedChannelUpdate>({
          twitchId: update.twitchId,
          isLive: nextIsLive,
          viewerCount: update.viewerCount,
          title: update.title,
          gameName: update.gameName,
          startedAt: update.startedAt,
        })
      );
      continue;
    }

    existing.viewerCount = update.viewerCount;
    existing.title = update.title;
    existing.gameName = update.gameName;
    existing.startedAt = update.startedAt;

    if (typeof nextIsLive === "boolean") {
      existing.isLive = nextIsLive;
    }
  }

  return Array.from(mergedUpdatesByTwitchId.values());
}

/**
 * 場景 2: 更新有變化的頻道（狀態變更 + 元數據更新）
 */
export async function updateChannelsWithChanges(
  changedUpdates: ChangedChannelUpdate[],
  liveUpdates: LiveChannelUpdate[],
  checkUpdateCandidates: Array<{ id: string; twitchChannelId: string }>,
  changedTwitchIds: Set<string>,
  now: Date
): Promise<{
  successCount: number;
  failCount: number;
  memorySkippedCount: number;
  lastError: unknown;
  succeededTwitchIds: Set<string>;
}> {
  let successCount = 0;
  let failCount = 0;
  let memorySkippedCount = 0;
  let lastError: unknown;
  // 回傳實際寫入成功的 twitchId，呼叫端只對這些頻道推播開/關台。
  // 批次失敗或記憶體超限跳過的頻道 DB 仍是舊狀態，下一輪會再偵測到同一個變化；
  // 若此輪照樣推播，DB 持續寫不進去時就會每分鐘重複 toast。
  const succeededTwitchIds = new Set<string>();

  const combinedUpdates = mergeChannelUpdates(changedUpdates, liveUpdates);

  // 原每批 15 筆 + 批間 sleep 150ms，一個
  // API 批（≤100 頻道）要 7 句 UPDATE + 近 1 秒空等。改整批一句
  // VALUES UPDATE、不 sleep；失敗時非基礎設施錯誤二分重試隔離
  // 毒丸列（同心跳 flush 先例），其餘頻道照常寫入並推播，不因
  // 一列壞資料整批每輪寫不進去。基礎設施錯誤（含 lock_timeout）
  // 不二分，整批計失敗、下一輪重偵測。
  const writeBatch = async (batch: MergedChannelUpdate[]): Promise<void> => {
    if (batch.length === 0) {
      return;
    }
    try {
      await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_BATCH_UPDATE, () =>
        retryDatabaseOperation(async () => {
          const values = batch.map((update) => {
            const isLiveValue = typeof update.isLive === "boolean" ? update.isLive : null;

            return Prisma.sql`(
              ${update.twitchId}::text,
              ${isLiveValue}::boolean,
              ${update.viewerCount}::integer,
              ${update.isLive !== false ? update.title : update.title || null}::text,
              ${update.isLive !== false ? update.gameName : update.gameName || null}::text,
              ${update.startedAt}::timestamptz,
              ${now}::timestamptz
            )`;
          });

          await prisma.$executeRaw(buildChangedChannelUpdateQuery(values));
        })
      );

      successCount += batch.length;
      for (const update of batch) {
        succeededTwitchIds.add(update.twitchId);
      }
    } catch (error) {
      if (batch.length > 1 && !isInfrastructureError(error)) {
        const mid = Math.floor(batch.length / 2);
        await writeBatch(batch.slice(0, mid));
        await writeBatch(batch.slice(mid));
        return;
      }
      failCount += batch.length;
      lastError = error;
      logger.error(
        "Jobs",
        `頻道狀態更新失敗（${batch.length} 筆）:`,
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  for (let i = 0; i < combinedUpdates.length; i += BASE_API_BATCH_SIZE) {
    // 記憶體保護：如果記憶體過高，中止剩餘更新
    if (memoryMonitor.isOverLimit()) {
      memorySkippedCount = combinedUpdates.length - i;
      logger.warn("Jobs", `記憶體超限，跳過剩餘 ${memorySkippedCount} 個頻道的 DB 更新`);
      break;
    }
    await writeBatch(combinedUpdates.slice(i, i + BASE_API_BATCH_SIZE));
  }

  // 更新未變化但需要更新檢查時間的頻道
  const unchangedChannelsNeedingUpdate = checkUpdateCandidates.filter(
    (c) => !changedTwitchIds.has(c.twitchChannelId)
  );

  if (unchangedChannelsNeedingUpdate.length > 0) {
    // 檢查時間只是輔助欄位，寫失敗不可往上拋。
    // 狀態批次已寫入成功，若這裡丟錯會讓呼叫端整輪跳過推播，
    // 而下一輪 DB 已是新狀態、不會再偵測到變化，開/關台通知就永久漏掉。
    try {
      await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_UNCHANGED_CHECK, () =>
        retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: {
              id: { in: unchangedChannelsNeedingUpdate.map((c) => c.id) },
              // 同上，停用頻道不可被寫回檢查時間
              isMonitored: true,
            },
            data: {
              lastLiveCheckAt: now,
            },
          })
        )
      );

      logger.debug(
        "Jobs",
        `✅ 已更新 ${unchangedChannelsNeedingUpdate.length} 個未變化頻道的檢查時間`
      );
    } catch (error) {
      logger.warn(
        "Jobs",
        `更新 ${unchangedChannelsNeedingUpdate.length} 個未變化頻道的檢查時間失敗:`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  return { successCount, failCount, memorySkippedCount, lastError, succeededTwitchIds };
}

export function buildChangedChannelUpdateQuery(values: ReturnType<typeof Prisma.sql>[]) {
  return Prisma.sql`
    WITH updates (
      "twitchChannelId",
      "isLiveValue",
      "viewerCount",
      "titleValue",
      "gameNameValue",
      "startedAtValue",
      "checkedAt"
    ) AS (
      VALUES ${Prisma.join(values)}
    )
    UPDATE channels
    SET
      "isLive" = COALESCE(
        (
          SELECT updates."isLiveValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "isLive"
      ),
      "currentViewerCount" = (
        SELECT updates."viewerCount"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      ),
      "currentTitle" = COALESCE(
        (
          SELECT updates."titleValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "currentTitle"
      ),
      "currentGameName" = COALESCE(
        (
          SELECT updates."gameNameValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "currentGameName"
      ),
      "currentStreamStartedAt" = (
        SELECT updates."startedAtValue"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      ),
      "lastLiveCheckAt" = (
        SELECT updates."checkedAt"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      )
    WHERE "twitchChannelId" IN (SELECT "twitchChannelId" FROM updates)
      -- Helix 查詢期間 cleanup 可能已停用頻道，不可再寫回 isLive=true
      AND "isMonitored" = true
      AND EXISTS (
        SELECT 1
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
          AND (updates."isLiveValue" IS NOT NULL OR channels."isLive" = true) -- 已下播不寫回舊觀眾數
          AND (
            (updates."isLiveValue" IS NOT NULL AND "isLive" IS DISTINCT FROM updates."isLiveValue")
            OR "currentViewerCount" IS DISTINCT FROM updates."viewerCount"::integer
            OR "currentTitle" IS DISTINCT FROM updates."titleValue"::text
            OR "currentGameName" IS DISTINCT FROM updates."gameNameValue"::text
            OR "currentStreamStartedAt" IS DISTINCT FROM updates."startedAtValue"::timestamptz
          )
      )
  `;
}

export async function fetchMonitoredCounts(): Promise<{
  scannedCount: number;
  slowChannelCount: number;
}> {
  // 一次 groupBy 同時取得監控總量與慢速輪詢總量（省一次資料庫往返）
  // 唯讀查詢在 retry 內層加逾時（同 fetchMonitoredChannelBatch）
  const countRows = await retryDatabaseOperation(() =>
    withTimeout(
      prisma.channel.groupBy({
        by: ["isLive"],
        where: {
          twitchChannelId: { not: "" },
          NOT: { twitchChannelId: { startsWith: DELETED_CHANNEL_ID_PREFIX } },
          isMonitored: true,
        },
        _count: { id: true },
      }),
      API_TIMEOUT_MS.LONG,
      "fetchMonitoredCounts timed out"
    )
  );
  return {
    scannedCount: countRows.reduce((sum, row) => sum + row._count.id, 0),
    slowChannelCount: countRows.find((r) => !r.isLive)?._count.id ?? 0,
  };
}
