import { Prisma } from "@prisma/client";

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import { cacheManager } from "../../utils/cache-manager";
import { persistSummaryRows } from "./viewer-summary-persistence.repository";
import { buildFollowedChannelsFromSource } from "./viewer-summary-read.repository";
import type { SummaryChannelSnapshot } from "./viewer.types";

const pendingSummarySyncs = new Map<string, Promise<void>>();
// 活躍觀眾的頻道列表快取幾乎每次輪詢都被清，每次未命中都觸發背景 sync。
// 改為每位觀眾 5 分鐘最多 sync 一次（本機 Map 時間戳；多實例下各自節流即可，sync 為冪等）。
const SUMMARY_SYNC_THROTTLE_MS = 5 * 60 * 1000;
const SUMMARY_SYNC_THROTTLE_PRUNE_SIZE = 10_000;
const lastSummarySyncAt = new Map<string, number>();

export function resetSummarySyncThrottleForTests(): void {
  lastSummarySyncAt.clear();
}

export async function refreshViewerChannelSummaryForViewer(viewerId: string): Promise<void> {
  const snapshotAt = new Date();
  const rows = await buildFollowedChannelsFromSource(viewerId);
  await persistSummaryRows(viewerId, rows, snapshotAt);
  await cacheManager.invalidateTag(`viewer:${viewerId}`);
}

/**
 * 從 lifetime_stats 同步 messageCount 和 totalWatchMin 到 summary 表
 * 確保即使 LEFT JOIN 失效，summary 表也有合理的最新值
 *
 * 拿掉 SET/WHERE 內兩次 viewer_channel_daily_stats 全歷史 SUM。
 * vcs."totalWatchMin" 唯一讀取端 fetchSummaryRows 已 GREATEST(lifetime, daily SUM, vcs)
 * 合併，sync 再算 daily SUM 只是重複成本；重建路徑（buildFollowedChannelsFromSource）仍含 daily。
 */
export async function syncSummaryStatsFromLifetime(viewerId: string): Promise<void> {
  try {
    // 先 FOR SHARE 鎖 viewer，與清除 tx 序列化，snapshot 不用舊值
    await prisma.$transaction(async (tx) => {
      await lockViewerWrites(tx, [viewerId]); // SV
      await tx.$executeRaw(Prisma.sql`
        SELECT id FROM viewers WHERE id = ${viewerId}::text FOR SHARE
      `);
      await tx.$executeRaw(Prisma.sql`
      UPDATE viewer_channel_summary
      SET
        "messageCount" = COALESCE(
          (SELECT l."totalMessages"
           FROM viewer_channel_lifetime_stats l
           WHERE l."viewerId" = viewer_channel_summary."viewerId"
             AND l."channelId" = viewer_channel_summary."channelId"),
          "messageCount"
        ),
        "totalWatchMin" = GREATEST(
          "totalWatchMin",
          COALESCE(
            (SELECT l."totalWatchTimeMinutes"
             FROM viewer_channel_lifetime_stats l
             WHERE l."viewerId" = viewer_channel_summary."viewerId"
               AND l."channelId" = viewer_channel_summary."channelId"),
            0
          )
        ),
        "updatedAt" = CURRENT_TIMESTAMP
      WHERE "viewerId" = ${viewerId}
        AND (
          "messageCount" IS DISTINCT FROM COALESCE(
            (SELECT l."totalMessages"
             FROM viewer_channel_lifetime_stats l
             WHERE l."viewerId" = viewer_channel_summary."viewerId"
               AND l."channelId" = viewer_channel_summary."channelId"),
            "messageCount"
          )
          OR "totalWatchMin" IS DISTINCT FROM GREATEST(
            "totalWatchMin",
            COALESCE(
              (SELECT l."totalWatchTimeMinutes"
               FROM viewer_channel_lifetime_stats l
               WHERE l."viewerId" = viewer_channel_summary."viewerId"
                 AND l."channelId" = viewer_channel_summary."channelId"),
              0
            )
          )
        )
      `);
    });
  } catch (error) {
    logger.debug("ViewerService", "從 lifetime_stats 同步摘要統計失敗", error);
  }
}

export function scheduleSummaryStatsSync(viewerId: string): Promise<void> {
  const existing = pendingSummarySyncs.get(viewerId);
  if (existing) {
    return existing;
  }

  // 每位觀眾節流，時間戳於啟動時記錄（失敗也算，避免錯誤時每次輪詢重試）
  const now = Date.now();
  const lastAt = lastSummarySyncAt.get(viewerId);
  if (lastAt !== undefined && now - lastAt < SUMMARY_SYNC_THROTTLE_MS) {
    return Promise.resolve();
  }
  if (lastSummarySyncAt.size >= SUMMARY_SYNC_THROTTLE_PRUNE_SIZE) {
    for (const [id, at] of lastSummarySyncAt) {
      if (now - at >= SUMMARY_SYNC_THROTTLE_MS) lastSummarySyncAt.delete(id);
    }
  }
  lastSummarySyncAt.set(viewerId, now);

  const syncPromise = syncSummaryStatsFromLifetime(viewerId).finally(() => {
    pendingSummarySyncs.delete(viewerId);
  });

  pendingSummarySyncs.set(viewerId, syncPromise);
  return syncPromise;
}

export async function refreshViewerChannelSummaryForChannels(
  snapshots: SummaryChannelSnapshot[]
): Promise<void> {
  if (snapshots.length === 0) {
    return;
  }

  try {
    const deduped = Array.from(
      snapshots
        .reduce(
          (map, snapshot) => map.set(snapshot.channelId, snapshot),
          new Map<string, SummaryChannelSnapshot>()
        )
        .values()
    );

    const CHUNK_SIZE = 120;
    for (let i = 0; i < deduped.length; i += CHUNK_SIZE) {
      const chunk = deduped.slice(i, i + CHUNK_SIZE);
      const values = chunk.map(
        (snapshot) =>
          Prisma.sql`(${snapshot.channelId}::text, ${snapshot.isLive}::boolean, ${snapshot.viewerCount}::integer, ${
            snapshot.streamStartedAt
          }::timestamptz, ${snapshot.category}::text)`
      );

      await prisma.$executeRaw(Prisma.sql`
        WITH updates("channelId", "isLive", "viewerCount", "streamStartedAt", category) AS (
          VALUES ${Prisma.join(values)}
        )
        UPDATE viewer_channel_summary
        SET
          "isLive" = (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "viewerCount" = (SELECT updates."viewerCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "streamStartedAt" = (SELECT updates."streamStartedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          category = (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "channelId" IN (SELECT "channelId" FROM updates)
          AND (
            "isLive" IS DISTINCT FROM (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR "viewerCount" IS DISTINCT FROM (SELECT updates."viewerCount"::integer FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR "streamStartedAt" IS DISTINCT FROM (SELECT updates."streamStartedAt"::timestamptz FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR category IS DISTINCT FROM (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
          )
      `);
    }
  } catch (error) {
    logger.warn("ViewerService", "更新摘要表中的頻道直播快照失敗", error);
  }
}
