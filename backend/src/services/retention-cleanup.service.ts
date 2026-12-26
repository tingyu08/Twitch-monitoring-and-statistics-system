/**
 * AEX（rescore-2 #31/#27）：保留清理工程準備（預設全不啟用）。
 *
 * - #31 CHEER_IDENTITY_RETENTION_DAYS 有設才跑：過期 cheer 明細把
 *   贊助者身分（twitchUserId/userName）清 null 並標匿名，bits 與列
 *   保留（收益彙總不變；但 Top 贊助者排行變成近 N 天，見文件）。
 *   message 現行寫入已固定 null，不在此處理。
 * - #31 PRIVACY_AUDIT_IP_RETENTION_DAYS 有設才跑：過期稽核列清
 *   ipAddress/userAgent，action/timestamp 稽核本身保留。
 * - #27 ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=true 才跑：只刪
 *   streamerId IS NULL（刪帳改 external 的線索）且停用、無追蹤、
 *   且全部 13 個關聯皆零參照的 channel 列——單句 DELETE 的
 *   NOT EXISTS 與刪除同 statement，不 cascade 刪任何人的歷史。
 *   有參照的殘留列不動，保留政策待使用者拍板（文件列選項）。
 * 分批更新的 WHERE 含「欄位仍非 null」，每批必收斂、不無限迴圈。
 * 建議天數與啟用前檢查（備份、影響筆數查詢）見 docs/technical/pending-decisions.md。
 */
import { Prisma } from "@prisma/client";

import { prisma } from "../db/prisma";
import { readEnv } from "../config/env-schema";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { WriteGuardKeys } from "../constants";
import { logger } from "../utils/logger";

const BATCH_SIZE = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;

async function runBatches(label: string, batch: () => Promise<number>): Promise<number> {
  let total = 0;
  while (true) {
    const affected = await runWithWriteGuard(WriteGuardKeys.DATA_RETENTION_DELETE, batch, {
      bulkDelete: true,
    });
    total += affected;
    if (affected < BATCH_SIZE) break;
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

export async function purgeOrphanChannels(): Promise<number> {
  if (!readEnv("ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS")) return 0;
  return runBatches("零參照孤兒頻道清除", () =>
    prisma.$executeRaw(Prisma.sql`
      DELETE FROM channels c
      WHERE c.id IN (
        SELECT id FROM channels
        WHERE "streamerId" IS NULL
          AND source = 'external'
          AND "isMonitored" = false
        LIMIT ${BATCH_SIZE}
      )
        AND NOT EXISTS (SELECT 1 FROM user_follows WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM channel_daily_stats WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM stream_sessions WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM viewer_channel_daily_stats WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM viewer_channel_messages WHERE "channelId" = c.id)
        AND NOT EXISTS (
          SELECT 1 FROM viewer_channel_message_daily_aggs WHERE "channelId" = c.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM viewer_channel_lifetime_stats WHERE "channelId" = c.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM extension_heartbeat_dedups WHERE "channelId" = c.id
        )
        AND NOT EXISTS (SELECT 1 FROM viewer_channel_summary WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM watch_time_recalc_queue WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM channel_hourly_stats WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM viewer_dashboard_layouts WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM viewer_channel_videos WHERE "channelId" = c.id)
        AND NOT EXISTS (SELECT 1 FROM viewer_channel_clips WHERE "channelId" = c.id)
    `)
  );
}
