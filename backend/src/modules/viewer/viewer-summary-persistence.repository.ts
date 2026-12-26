import { Prisma } from "@prisma/client";

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { lockViewerEligible } from "../../utils/viewer-eligibility";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import type {
  ExistingSummaryRow,
  FollowedChannelResult,
  PersistableSummaryRow,
} from "./viewer.types";

const IN_QUERY_CHUNK_SIZE = 100;
const SUMMARY_WRITE_CHUNK_SIZE = 50;

function buildNextSummaryRows(rows: FollowedChannelResult[]): Map<string, PersistableSummaryRow> {
  const nextRows = new Map<string, PersistableSummaryRow>();
  for (const row of rows) {
    // 複製新物件：computed 之後還要回給使用者，不可就地改
    nextRows.set(row.id, {
      channelId: row.id,
      channelName: row.channelName,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      category: row.category,
      isLive: row.isLive,
      viewerCount: row.viewerCount,
      streamStartedAt: row.streamStartedAt,
      lastWatched: row.lastWatched,
      totalWatchMin: row.totalWatchMinutes,
      messageCount: row.messageCount,
      isExternal: row.isExternal,
      followedAt: row.followedAt,
    });
  }
  return nextRows;
}

async function applyLifetimeCounts(
  tx: Prisma.TransactionClient,
  viewerId: string,
  nextRows: Map<string, PersistableSummaryRow>
): Promise<void> {
  // 鎖後重讀 lifetime messageCount，避免清除訊息
  // 後把鎖前算出的舊值寫回 summary
  const lifetimeRows = await tx.viewerChannelLifetimeStats.findMany({
    where: { viewerId },
    select: { channelId: true, totalMessages: true, totalWatchTimeMinutes: true },
  });
  const lifetimeByChannel = new Map(lifetimeRows.map((r) => [r.channelId, r]));
  for (const row of nextRows.values()) {
    const lt = lifetimeByChannel.get(row.channelId);
    row.messageCount = lt?.totalMessages ?? 0;
    if (lt && Number.isFinite(lt.totalWatchTimeMinutes))
      row.totalWatchMin = Math.max(lt.totalWatchTimeMinutes, 0); // SV
  }
}

function planSummaryWrites(
  existingRows: ExistingSummaryRow[],
  nextRows: Map<string, PersistableSummaryRow>,
  snapshotAt: Date
): { deletes: string[]; inserts: PersistableSummaryRow[]; updates: PersistableSummaryRow[] } {
  const existingByChannelId = new Map(existingRows.map((row) => [row.channelId, row]));
  const deletes: string[] = [];
  const inserts: PersistableSummaryRow[] = [];
  const updates: PersistableSummaryRow[] = [];

  for (const existing of existingRows) {
    if (
      !nextRows.has(existing.channelId) &&
      (!existing.updatedAt || existing.updatedAt < snapshotAt)
    ) {
      deletes.push(existing.channelId); // TB
    }
  }

  for (const nextRow of nextRows.values()) {
    const existing = existingByChannelId.get(nextRow.channelId);
    if (!existing) {
      inserts.push(nextRow);
      continue;
    }
    if (hasSummaryRowChanges(existing, nextRow)) {
      updates.push(nextRow);
    }
  }
  return { deletes, inserts, updates };
}

async function executeSummaryDeletes(
  tx: Prisma.TransactionClient,
  viewerId: string,
  deletes: string[]
): Promise<void> {
  for (let i = 0; i < deletes.length; i += IN_QUERY_CHUNK_SIZE) {
    const deleteChunk = deletes.slice(i, i + IN_QUERY_CHUNK_SIZE);
    await tx.$executeRaw(Prisma.sql`
    DELETE FROM viewer_channel_summary
    WHERE "viewerId" = ${viewerId}
      AND "channelId" IN (${Prisma.join(deleteChunk)})
  `);
  }
}

async function executeSummaryInserts(
  tx: Prisma.TransactionClient,
  viewerId: string,
  inserts: PersistableSummaryRow[]
): Promise<void> {
  for (let i = 0; i < inserts.length; i += SUMMARY_WRITE_CHUNK_SIZE) {
    const insertChunk = inserts.slice(i, i + SUMMARY_WRITE_CHUNK_SIZE);
    const values = insertChunk.map(
      (row) =>
        Prisma.sql`(
      ${viewerId}::text,
      ${row.channelId}::text,
      ${row.channelName}::text,
      ${row.displayName}::text,
      ${row.avatarUrl}::text,
      ${row.category}::text,
      ${row.isLive}::boolean,
      ${row.viewerCount}::integer,
      ${row.streamStartedAt}::timestamptz,
      ${row.lastWatched}::timestamptz,
      ${row.totalWatchMin}::integer,
      ${row.messageCount}::integer,
      ${row.isExternal}::boolean,
      ${row.followedAt}::timestamptz,
      CURRENT_TIMESTAMP
    )`
    );

    await tx.$executeRaw(Prisma.sql`
    INSERT INTO viewer_channel_summary (
      "viewerId",
      "channelId",
      "channelName",
      "displayName",
      "avatarUrl",
      category,
      "isLive",
      "viewerCount",
      "streamStartedAt",
      "lastWatched",
      "totalWatchMin",
      "messageCount",
      "isExternal",
      "followedAt",
      "updatedAt"
    )
    VALUES ${Prisma.join(values)}
    -- 並發刷新（getFollowedChannels）可能在 findMany 之後
    -- 搶先插入同一 (viewerId, channelId)，改 upsert 避免撞主鍵整批失敗。
    ON CONFLICT ("viewerId", "channelId") DO UPDATE SET
      "channelName" = EXCLUDED."channelName",
      "displayName" = EXCLUDED."displayName",
      "avatarUrl" = EXCLUDED."avatarUrl",
      category = EXCLUDED.category,
      "isLive" = EXCLUDED."isLive",
      "viewerCount" = EXCLUDED."viewerCount",
      "streamStartedAt" = EXCLUDED."streamStartedAt",
      "lastWatched" = EXCLUDED."lastWatched",
      "totalWatchMin" = EXCLUDED."totalWatchMin",
      "messageCount" = EXCLUDED."messageCount",
      "isExternal" = EXCLUDED."isExternal",
      "followedAt" = EXCLUDED."followedAt",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
  }
}

async function executeSummaryUpdates(
  tx: Prisma.TransactionClient,
  viewerId: string,
  updates: PersistableSummaryRow[]
): Promise<void> {
  for (let i = 0; i < updates.length; i += SUMMARY_WRITE_CHUNK_SIZE) {
    const updateChunk = updates.slice(i, i + SUMMARY_WRITE_CHUNK_SIZE);
    const values = updateChunk.map(
      (row) =>
        Prisma.sql`(
      ${row.channelId}::text,
      ${row.channelName}::text,
      ${row.displayName}::text,
      ${row.avatarUrl}::text,
      ${row.category}::text,
      ${row.isLive}::boolean,
      ${row.viewerCount}::integer,
      ${row.streamStartedAt}::timestamptz,
      ${row.lastWatched}::timestamptz,
      ${row.totalWatchMin}::integer,
      ${row.messageCount}::integer,
      ${row.isExternal}::boolean,
      ${row.followedAt}::timestamptz
    )`
    );

    await tx.$executeRaw(Prisma.sql`
    WITH updates(
      "channelId",
      "channelName",
      "displayName",
      "avatarUrl",
      category,
      "isLive",
      "viewerCount",
      "streamStartedAt",
      "lastWatched",
      "totalWatchMin",
      "messageCount",
      "isExternal",
      "followedAt"
    ) AS (
      VALUES ${Prisma.join(values)}
    )
    UPDATE viewer_channel_summary
    SET
      "channelName" = (SELECT updates."channelName" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "displayName" = (SELECT updates."displayName" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "avatarUrl" = (SELECT updates."avatarUrl" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      category = (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "isLive" = (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "viewerCount" = (SELECT updates."viewerCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "streamStartedAt" = (SELECT updates."streamStartedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "lastWatched" = (SELECT updates."lastWatched" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "totalWatchMin" = (SELECT updates."totalWatchMin" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "messageCount" = (SELECT updates."messageCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "isExternal" = (SELECT updates."isExternal" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "followedAt" = (SELECT updates."followedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE "viewerId" = ${viewerId}
      AND "channelId" IN (SELECT "channelId" FROM updates)
  `);
  }
}

export async function persistSummaryRows(
  viewerId: string,
  rows: FollowedChannelResult[],
  snapshotAt = new Date()
): Promise<void> {
  try {
    if (rows.length === 0) {
      // 空 rows 只刪不寫，不需資格檢查
      await prisma.$executeRaw(Prisma.sql`
        DELETE FROM viewer_channel_summary
        WHERE "viewerId" = ${viewerId} AND "updatedAt" < ${snapshotAt}
      `); // 不刪快照後新建列
      return;
    }

    const nextRows = buildNextSummaryRows(rows);

    await prisma.$transaction(
      async (tx) => {
        await lockViewerWrites(tx, [viewerId]); // SV
        const eligible = await lockViewerEligible(tx, viewerId);
        if (!eligible) {
          return;
        }
        await applyLifetimeCounts(tx, viewerId, nextRows);
        const existingRows = await tx.viewerChannelSummary.findMany({
          where: { viewerId },
          select: {
            channelId: true,
            channelName: true,
            displayName: true,
            avatarUrl: true,
            category: true,
            isLive: true,
            viewerCount: true,
            streamStartedAt: true,
            lastWatched: true,
            totalWatchMin: true,
            messageCount: true,
            isExternal: true,
            followedAt: true,
            updatedAt: true,
          },
        });

        const { deletes, inserts, updates } = planSummaryWrites(existingRows, nextRows, snapshotAt);

        // 寫入段整段包 tx，開頭 FOR SHARE 檢查 viewer 資格
        // 刪帳已 commit 就整段跳過，避免重建摘要永久殘留。
        // 不合格直接 return 不 throw，否則 pending 重試機制會一直重排。
        await executeSummaryDeletes(tx, viewerId, deletes);
        await executeSummaryInserts(tx, viewerId, inserts);
        await executeSummaryUpdates(tx, viewerId, updates);
      },
      { maxWait: 6000, timeout: 15000 }
    );
  } catch (error) {
    logger.warn("ViewerService", "寫入 viewer_channel_summary 失敗", error);
    // 不再吞錯，讓 follow-sync/ lifetime job的摘要刷新
    // 能偵測寫入失敗並排回 pending 重試；getFollowedChannels 降級路徑由呼叫端 catch。
    throw error;
  }
}

function hasSummaryRowChanges(
  existing: {
    channelName: string;
    displayName: string;
    avatarUrl: string;
    category: string | null;
    isLive: boolean;
    viewerCount: number | null;
    streamStartedAt: Date | null;
    lastWatched: Date | null;
    totalWatchMin: number;
    messageCount: number;
    isExternal: boolean;
    followedAt: Date | null;
  },
  next: PersistableSummaryRow
): boolean {
  return (
    existing.channelName !== next.channelName ||
    existing.displayName !== next.displayName ||
    existing.avatarUrl !== next.avatarUrl ||
    existing.category !== next.category ||
    existing.isLive !== next.isLive ||
    existing.viewerCount !== next.viewerCount ||
    normalizeComparableDate(existing.streamStartedAt) !==
      normalizeComparableDate(next.streamStartedAt) ||
    normalizeComparableDate(existing.lastWatched) !== normalizeComparableDate(next.lastWatched) ||
    existing.totalWatchMin !== next.totalWatchMin ||
    existing.messageCount !== next.messageCount ||
    existing.isExternal !== next.isExternal ||
    normalizeComparableDate(existing.followedAt) !== normalizeComparableDate(next.followedAt)
  );
}

function normalizeComparableDate(value: Date | string | null): number | null {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  const timestamp = date.getTime();
  return Number.isNaN(timestamp) ? null : timestamp;
}
