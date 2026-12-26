/**
 * 保留清理工程準備（預設全不啟用）。
 *
 * - CHEER_IDENTITY_RETENTION_DAYS 有設才跑：過期 cheer 明細把
 *   贊助者身分（twitchUserId/userName）清 null 並標匿名，bits 與列
 *   保留（收益彙總不變；但 Top 贊助者排行變成近 N 天，見文件）。
 *   message 現行寫入已固定 null，不在此處理。
 * - PRIVACY_AUDIT_IP_RETENTION_DAYS 有設才跑：過期稽核列清
 *   ipAddress/userAgent，action/timestamp 稽核本身保留。
 * - ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=true 才跑：只刪
 *   streamerId IS NULL（刪帳改 external 的線索）且停用、無追蹤、
 *   且全部 14 個關聯皆零參照的 channel 列。參照過濾在取批之前，
 *   每批必為可刪列，不會被有參照的候選擋住後面的孤兒。單句
 *   DELETE 的 NOT EXISTS 與刪除同 statement；但 statement 開始後
 *   才插入的子列不在檢查範圍，仍可能被外鍵 cascade 連帶刪除，
 *   這是已知殘餘（要根治須先鎖候選列再複查）。有參照的殘留列
 *   不動，保留政策待使用者拍板（文件列選項）。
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

// 孤兒清除用小批次：部分關聯表沒有 channelId 開頭的索引，每刪一列
// 外鍵 cascade 都要在那些表各找一次；批次太大可能撞 statement
// timeout 且每天在同一處失敗。啟用前應評估補索引。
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
            AND NOT EXISTS (SELECT 1 FROM channel_daily_stats WHERE "channelId" = ch.id)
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
