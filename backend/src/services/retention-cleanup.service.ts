/**
 * 保留清理（預設啟用，2026-12-27 定案；env 設 0/false 停用）。
 *
 * - CHEER_IDENTITY_RETENTION_DAYS（預設 365，0 停用）：過期 cheer
 *   明細把贊助者身分（twitchUserId/userName）清 null 並標匿名，
 *   bits 與列保留（收益彙總不變；Top 贊助者排行只計所選期間，且身分僅保留近 N 天）。
 *   message 現行寫入已固定 null，不在此處理。
 * - PRIVACY_AUDIT_IP_RETENTION_DAYS（預設 90，0 停用）：過期稽核
 *   列清 ipAddress/userAgent，action/timestamp 稽核本身保留。
 * - ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS（預設啟用，false 關）：
 *   只刪 streamerId IS NULL（刪帳改 external 的線索）且停用、
 *   無追蹤、且全部 13 個關聯皆零參照的 channel 列。參照過濾在
 *   取批之前，每批必為可刪列，不會被有參照的候選擋住後面的孤兒。
 *   單句 DELETE 的 NOT EXISTS 與刪除同 statement；但 statement
 *   開始後才插入的子列不在檢查範圍，仍可能被外鍵 cascade 連帶
 *   刪除，這是已知殘餘（要根治須先鎖候選列再複查）。有參照的
 *   殘留列不刪，改由下方匿名化移除識別欄位。
 * 分批更新的 WHERE 含「欄位仍非 null」，每批必收斂、不無限迴圈。
 * 定案記錄與改回方式見 docs/technical/pending-decisions.md。
 */
import { Prisma } from "@prisma/client";
import type { Channel } from "@prisma/client";

import { prisma } from "../db/prisma";
import { readEnv } from "../config/env-schema";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { CacheTags, WriteGuardKeys } from "../constants";
import { cacheManager } from "../utils/cache-manager";
import { endOpenSessionsForDisabledChannels } from "./stream-session.service";
import { wakePersistedWatchTimeTargets } from "./watch-time-recalc-wakeup";
import { logger } from "../utils/logger";
import {
  DELETED_CHANNEL_ID_LIKE_PATTERN,
  DELETED_CHANNEL_ID_PREFIX,
  DELETED_CHANNEL_NAME,
} from "../utils/deleted-channel";

const BATCH_SIZE = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;

async function runBatches(
  label: string,
  batch: () => Promise<number>,
  batchSize: number = BATCH_SIZE
): Promise<number> {
  let total = 0;
  while (true) {
    const affected = await runWithWriteGuard(WriteGuardKeys.DATA_RETENTION_DELETE, batch, {
      bulkDelete: true,
    });
    total += affected;
    if (affected < batchSize) break;
  }
  if (total > 0) logger.info("DataRetention", `${label}：處理 ${total} 筆`);
  return total;
}

export async function cleanupCheerIdentityRetention(now = new Date()): Promise<number> {
  const days = readEnv("CHEER_IDENTITY_RETENTION_DAYS");
  if (days === undefined) return 0;
  const before = new Date(now.getTime() - days * DAY_MS);
  return runBatches("cheer 贊助者身分保留清理", () =>
    prisma.$executeRaw(Prisma.sql`
      UPDATE cheer_events
      SET "twitchUserId" = NULL, "userName" = NULL, "isAnonymous" = true
      WHERE id IN (
        SELECT id FROM cheer_events
        WHERE "cheeredAt" < ${before}
          AND ("twitchUserId" IS NOT NULL OR "userName" IS NOT NULL)
        ORDER BY "cheeredAt" ASC
        LIMIT ${BATCH_SIZE}
      )
    `)
  );
}

export async function cleanupPrivacyAuditIpRetention(now = new Date()): Promise<number> {
  const days = readEnv("PRIVACY_AUDIT_IP_RETENTION_DAYS");
  if (days === undefined) return 0;
  const before = new Date(now.getTime() - days * DAY_MS);
  return runBatches("隱私稽核 IP 保留清理", () =>
    prisma.$executeRaw(Prisma.sql`
      UPDATE privacy_audit_logs
      SET "ipAddress" = NULL, "userAgent" = NULL
      WHERE id IN (
        SELECT id FROM privacy_audit_logs
        WHERE "timestamp" < ${before}
          AND ("ipAddress" IS NOT NULL OR "userAgent" IS NOT NULL)
        ORDER BY "timestamp" ASC
        LIMIT ${BATCH_SIZE}
      )
    `)
  );
}

// 孤兒清除用小批次：viewer_channel_daily_stats、
// extension_heartbeat_dedups、watch_time_recalc_queue、
// viewer_dashboard_layouts 沒有 channelId 開頭的索引，每刪一列
// 外鍵 cascade 都要在那些表各找一次；批次太大可能撞 statement
// timeout 且每天在同一處失敗。候選極少、批次 200 足夠，不補索引。
const ORPHAN_CHANNEL_BATCH_SIZE = 200;

export async function purgeOrphanChannels(): Promise<number> {
  if (!readEnv("ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS")) return 0;
  // 外層重複三個純量條件：頻道在等待列鎖期間若被重新登入者認領
  // （streamerId 被填回），DELETE 鎖後重驗時要能擋下，不可只驗 id。
  return runBatches(
    "零參照孤兒頻道清除",
    () =>
      prisma.$executeRaw(Prisma.sql`
      DELETE FROM channels c
      WHERE c."streamerId" IS NULL
        AND c.source = 'external'
        AND c."isMonitored" = false
        AND c.id IN (
          SELECT ch.id FROM channels ch
          WHERE ch."streamerId" IS NULL
            AND ch.source = 'external'
            AND ch."isMonitored" = false
            AND NOT EXISTS (SELECT 1 FROM user_follows WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM stream_sessions WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM viewer_channel_daily_stats WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM viewer_channel_messages WHERE "channelId" = ch.id)
            AND NOT EXISTS (
              SELECT 1 FROM viewer_channel_message_daily_aggs WHERE "channelId" = ch.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM viewer_channel_lifetime_stats WHERE "channelId" = ch.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM extension_heartbeat_dedups WHERE "channelId" = ch.id
            )
            AND NOT EXISTS (SELECT 1 FROM viewer_channel_summary WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM watch_time_recalc_queue WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM channel_hourly_stats WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM viewer_dashboard_layouts WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM viewer_channel_videos WHERE "channelId" = ch.id)
            AND NOT EXISTS (SELECT 1 FROM viewer_channel_clips WHERE "channelId" = ch.id)
          LIMIT ${ORPHAN_CHANNEL_BATCH_SIZE}
        )
    `),
    ORPHAN_CHANNEL_BATCH_SIZE
  );
}

const STALE_FOLLOWER_DAYS = 90;
const ANONYMIZE_BATCH_SIZE = 200;

async function deleteStaleFollowsOfDeletedChannels(now: Date): Promise<number> {
  const staleBefore = new Date(now.getTime() - STALE_FOLLOWER_DAYS * DAY_MS);
  return runBatches("刪帳頻道失聯追蹤清除", () =>
    prisma.$executeRaw(Prisma.sql`
      DELETE FROM user_follows uf
      WHERE uf.id IN (
        SELECT f.id FROM user_follows f
        JOIN channels dc ON dc.id = f."channelId"
        WHERE dc."streamerId" IS NULL
          AND dc.source = 'external'
          AND dc."twitchChannelId" NOT LIKE ${DELETED_CHANNEL_ID_LIKE_PATTERN}
          AND NOT EXISTS (
            SELECT 1 FROM viewers v
            WHERE v.id = f."userId"
              AND (
                v."updatedAt" >= ${staleBefore}
                OR EXISTS (
                  SELECT 1 FROM twitch_tokens t
                  WHERE t."viewerId" = v.id AND t.status = 'active'
                )
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM streamers s
            WHERE s.id = f."userId"
              AND (
                s."updatedAt" >= ${staleBefore}
                OR EXISTS (
                  SELECT 1 FROM twitch_tokens t
                  WHERE t."streamerId" = s.id AND t.status = 'active'
                )
              )
          )
        LIMIT ${BATCH_SIZE}
      )
    `)
  );
}

async function deactivateUnfollowedDeletedChannels(): Promise<string[]> {
  const candidates = await prisma.channel.findMany({
    where: {
      streamerId: null,
      source: "external",
      isMonitored: true,
      twitchChannelId: { not: { startsWith: DELETED_CHANNEL_ID_PREFIX } },
      userFollows: { none: {} },
    },
    select: { id: true },
    take: ANONYMIZE_BATCH_SIZE,
  });
  if (candidates.length === 0) return [];
  const ids = candidates.map((c) => c.id);
  let closedSessions = 0;
  const updated = await runWithWriteGuard(WriteGuardKeys.DATA_RETENTION_DELETE, () =>
    prisma.$transaction(
      async (tx) => {
        const result = await tx.channel.updateMany({
          where: {
            id: { in: ids },
            streamerId: null,
            source: "external",
            isMonitored: true,
            userFollows: { none: {} },
          },
          data: {
            isMonitored: false,
            isLive: false,
            currentViewerCount: 0,
            currentStreamStartedAt: null,
            lastLiveCheckAt: null,
          },
        });
        if (result.count > 0) {
          // 同交易關場次並排關台前留言者的 watch-time 重算待辦
          closedSessions = await endOpenSessionsForDisabledChannels(tx, ids);
        }
        return result.count;
      },
      // 待辦入列 FK 等待比照結束交易（stream-session.service）
      { maxWait: 6000, timeout: 15000 }
    )
  );
  if (closedSessions > 0) {
    wakePersistedWatchTimeTargets();
  }
  return updated > 0 ? ids : [];
}

async function anonymizeOneDeletedChannel(channelId: string): Promise<boolean> {
  return runWithWriteGuard(WriteGuardKeys.DATA_RETENTION_DELETE, () =>
    prisma.$transaction(async (tx) => {
      // 先鎖候選列：未提交的新追蹤會被外鍵檢查擋在列鎖外，
      // 下一句 UPDATE 以新快照重驗全部條件，不會匿名化剛被
      // 追蹤或剛被重新登入認領的頻道。
      const locked = await tx.$queryRaw<Array<Pick<Channel, "id">>>(Prisma.sql`
        SELECT id FROM channels WHERE id = ${channelId} FOR UPDATE SKIP LOCKED
      `);
      if (locked.length === 0) return false;
      const updated = await tx.$executeRaw(Prisma.sql`
        UPDATE channels
        SET "channelName" = ${DELETED_CHANNEL_NAME},
            "twitchChannelId" = ${DELETED_CHANNEL_ID_PREFIX} || id,
            "channelUrl" = NULL,
            "currentTitle" = NULL,
            "currentGameName" = NULL,
            "currentViewerCount" = 0,
            "isLive" = false,
            "currentStreamStartedAt" = NULL,
            "lastLiveCheckAt" = NULL,
            "updatedAt" = NOW()
        WHERE id = ${channelId}
          AND "streamerId" IS NULL
          AND source = 'external'
          AND "isMonitored" = false
          AND "twitchChannelId" NOT LIKE ${DELETED_CHANNEL_ID_LIKE_PATTERN}
          AND NOT EXISTS (SELECT 1 FROM user_follows WHERE "channelId" = ${channelId})
      `);
      if (updated === 0) return false;
      await tx.$executeRaw(Prisma.sql`
        UPDATE stream_sessions
        SET title = NULL, "twitchStreamId" = NULL, "updatedAt" = NOW()
        WHERE "channelId" = ${channelId}
          AND (title IS NOT NULL OR "twitchStreamId" IS NOT NULL)
      `);
      await tx.viewerChannelVideo.deleteMany({ where: { channelId } });
      await tx.viewerChannelClip.deleteMany({ where: { channelId } });
      return true;
    })
  );
}

async function rescanAnonymizedSummaries(): Promise<number> {
  return runBatches("已匿名化頻道摘要名收斂", () =>
    prisma.$executeRaw(Prisma.sql`
      UPDATE viewer_channel_summary vcs
      SET "channelName" = ${DELETED_CHANNEL_NAME},
          "displayName" = ${DELETED_CHANNEL_NAME},
          "avatarUrl" = ''
      WHERE vcs."channelId" IN (
        SELECT id FROM channels
        WHERE "twitchChannelId" LIKE ${DELETED_CHANNEL_ID_LIKE_PATTERN}
      )
        AND (vcs."channelName" <> ${DELETED_CHANNEL_NAME}
          OR vcs."displayName" <> ${DELETED_CHANNEL_NAME})
    `)
  );
}

/**
 * 刪帳頻道匿名化（預設啟用，false 關）。
 *
 * streamerId IS NULL 且 source='external' 是刪帳標記：頻道列只有
 * 登入與追蹤同步兩條建立路徑、都必帶 streamerId（從未註冊的
 * 外部頻道也有佔位 streamer 列），只有刪帳會把 streamerId 設
 * null。仍有活躍追蹤者時頻道是公開外部頻道、照常監控顯示；
 * 追蹤者失聯（無 active token 且帳號 90 天未更新，登出會刪
 * token、追蹤同步永遠等不到其離開）不再算數，刪其追蹤列；
 * 近期更新或仍有 active token 任一成立都算存活、不刪。
 * 無追蹤後停監控、關場次，再逐頻道匿名化識別欄位：頻道名與
 * 摘要名改佔位、twitchChannelId 改 DELETED_CHANNEL_<id>（不可
 * 逆，重新登入建新列、舊統計以 channel id 連結保留但不接回）、
 * 清頻道網址與直播快取、場次標題與 twitchStreamId 清 null、
 * 刪觀眾側影片/剪輯列（網址與標題可反查且公開端點會回傳）。
 * 摘要名每日重掃收斂（並行刷新可能寫回舊名）；只比對名稱，
 * avatarUrl 刷新會填 ui-avatars 網址、比對會每天來回改寫。
 */
export async function anonymizeDeletedChannels(now = new Date()): Promise<number> {
  if (!readEnv("ACCOUNT_DELETION_ANONYMIZE_CHANNELS")) return 0;
  await deleteStaleFollowsOfDeletedChannels(now);
  const deactivatedIds = await deactivateUnfollowedDeletedChannels();

  let anonymized = 0;
  const anonymizedIds: string[] = [];
  let cursor = "";
  for (;;) {
    const candidates = await prisma.channel.findMany({
      where: {
        streamerId: null,
        source: "external",
        isMonitored: false,
        twitchChannelId: { not: { startsWith: DELETED_CHANNEL_ID_PREFIX } },
        userFollows: { none: {} },
        id: { gt: cursor },
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: ANONYMIZE_BATCH_SIZE,
    });
    const lastCandidate = candidates[candidates.length - 1];
    if (!lastCandidate) break;
    // 以 id 游標推進：重驗跳過的列不會被無限重選
    cursor = lastCandidate.id;
    for (const candidate of candidates) {
      if (await anonymizeOneDeletedChannel(candidate.id)) {
        anonymized += 1;
        anonymizedIds.push(candidate.id);
      }
    }
    if (candidates.length < ANONYMIZE_BATCH_SIZE) break;
  }

  const rescanned = await rescanAnonymizedSummaries();
  if (anonymized > 0) {
    logger.info("DataRetention", `刪帳頻道匿名化：處理 ${anonymized} 筆`);
  }
  if (anonymized > 0 || deactivatedIds.length > 0 || rescanned > 0) {
    await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS).catch((): undefined => undefined);
    for (const id of [...anonymizedIds, ...deactivatedIds]) {
      await cacheManager.invalidateTag(`channel:${id}`).catch((): undefined => undefined);
    }
  }
  return anonymized;
}
