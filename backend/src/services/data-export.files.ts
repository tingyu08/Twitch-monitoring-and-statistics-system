/**
 * Data Export JSON 檔案生成（自 data-export.service 拆出）。
 */
import type { Prisma, RefreshTokenFamily } from "@prisma/client";

import { prisma } from "../db/prisma";
import * as fs from "fs";
import * as path from "path";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import type { ExportStreamWriter, ExportViewerData } from "./data-export.shared";
import { lifetimeStatsAggregator } from "./lifetime-stats-aggregator.service";
import { refreshViewerChannelSummaryForViewer } from "./viewer-summary-refresh.service";

/**
 * 生成 JSON 檔案
 */
export async function generateJsonFiles(
  exportDir: string,
  data: {
    viewer: ExportViewerData;
  }
): Promise<void> {
  const jsonDir = path.join(exportDir, "json");

  // profile.json - 基本資料
  const profile = {
    id: data.viewer.id,
    twitchUserId: data.viewer.twitchUserId,
    displayName: data.viewer.displayName,
    avatarUrl: data.viewer.avatarUrl,
    isAnonymized: data.viewer.isAnonymized,
    anonymizedAt: data.viewer.anonymizedAt,
    collectionPaused: data.viewer.collectionPaused,
    consentedAt: data.viewer.consentedAt,
    consentVersion: data.viewer.consentVersion,
    deletedAt: data.viewer.deletedAt,
    createdAt: data.viewer.createdAt,
    updatedAt: data.viewer.updatedAt,
  };
  await fs.promises.writeFile(path.join(jsonDir, "profile.json"), JSON.stringify(profile, null, 2));

  // privacy-settings.json - 隱私設定
  if (data.viewer.privacyConsent) {
    const privacySettings = {
      consentVersion: data.viewer.privacyConsent.consentVersion,
      consentGivenAt: data.viewer.privacyConsent.consentGivenAt,
      collectDailyWatchTime: data.viewer.privacyConsent.collectDailyWatchTime,
      collectWatchTimeDistribution: data.viewer.privacyConsent.collectWatchTimeDistribution,
      collectMonthlyAggregates: data.viewer.privacyConsent.collectMonthlyAggregates,
      collectChatMessages: data.viewer.privacyConsent.collectChatMessages,
      collectInteractions: data.viewer.privacyConsent.collectInteractions,
      collectInteractionFrequency: data.viewer.privacyConsent.collectInteractionFrequency,
      collectBadgeProgress: data.viewer.privacyConsent.collectBadgeProgress,
      collectFootprintData: data.viewer.privacyConsent.collectFootprintData,
      collectRankings: data.viewer.privacyConsent.collectRankings,
      collectRadarAnalysis: data.viewer.privacyConsent.collectRadarAnalysis,
      updatedAt: data.viewer.privacyConsent.updatedAt,
    };
    await fs.promises.writeFile(
      path.join(jsonDir, "privacy-settings.json"),
      JSON.stringify(privacySettings, null, 2)
    );
  }
}

// 匯出納入隱私審計記錄（含 IP/User-Agent），
// 存取權涵蓋此類資料（政策不再宣稱完整副本）
export async function generateAuditLogJson(exportDir: string, viewerId: string): Promise<void> {
  const logs = await prisma.privacyAuditLog.findMany({
    where: { viewerId },
    orderBy: { timestamp: "asc" },
    select: { action: true, details: true, ipAddress: true, userAgent: true, timestamp: true },
  });
  await fs.promises.writeFile(
    path.join(exportDir, "json", "privacy-audit-log.json"),
    JSON.stringify(logs, null, 2)
  );
}

// 追蹤清單也是個人資料；觀眾與實況主兩種身分的追蹤都納入
// （比照刪帳兩型都處理）。streamerId 由 twitchUserId 查，無實況主列時只查觀眾型。
export async function generateFollowsJson(
  exportDir: string,
  viewerId: string,
  twitchUserId: string | null
): Promise<void> {
  const streamer = twitchUserId
    ? await prisma.streamer.findUnique({ where: { twitchUserId }, select: { id: true } })
    : null;
  const follows = await prisma.userFollow.findMany({
    where: {
      OR: [
        { userId: viewerId, userType: "viewer" },
        ...(streamer ? [{ userId: streamer.id, userType: "streamer" }] : []),
      ],
    },
    include: { channel: { select: { channelName: true } } },
    orderBy: { followedAt: "asc" },
  });
  const rows = follows.map((f) => ({
    userType: f.userType,
    channelName: f.channel?.channelName,
    followedAt: f.followedAt,
    createdAt: f.createdAt,
  }));
  await fs.promises.writeFile(
    path.join(exportDir, "json", "follows.json"),
    JSON.stringify(rows, null, 2)
  );
}

// 本人送出的 cheer 也是個資，納入匯出。message 已停讀寫
// （留言原文不落地、既有值已清除），保留 null 鍵維持匯出形狀。
export async function generateCheerEventsJson(
  exportDir: string,
  twitchUserId: string | null
): Promise<void> {
  const rows = twitchUserId
    ? await prisma.cheerEvent.findMany({
        where: { twitchUserId },
        select: {
          bits: true,
          userName: true,
          isAnonymous: true,
          cheeredAt: true,
          // cheer 只連到實況主，帳號要經其頻道列取得；twitchChannelId
          // 唯一，一位實況主只有一個頻道
          streamer: { select: { channels: { select: { channelName: true }, take: 1 } } },
        },
        orderBy: { cheeredAt: "asc" },
      })
    : [];
  await fs.promises.writeFile(
    path.join(exportDir, "json", "cheer-events.json"),
    JSON.stringify(
      rows.map((r) => ({
        // 必須是 Twitch 帳號：同一份匯出的其他檔案都以帳號標頻道，
        // 寫顯示名稱會對不起來
        channelName: r.streamer?.channels[0]?.channelName,
        userName: r.userName,
        bits: r.bits,
        message: null,
        isAnonymous: r.isAnonymous,
        cheeredAt: r.cheeredAt,
      })),
      null,
      2
    )
  );
}

type LifetimeStatsRow = Prisma.ViewerChannelLifetimeStatsGetPayload<{
  include: { channel: { select: { channelName: true } } };
}>;

/**
 * 心跳與訊息 flush 只累加總量，平均、活躍天數與連續天數要等彙總才
 * 更新。匯出前每一列都必須比照足跡頁（viewer-lifetime-stats.service）
 * 重新彙總，否則總時數是現值、平均與天數停在上次彙總，首次觀看當天
 * 甚至有總量卻活躍 0 天。不可改用 aggregateStatsBatch：它對沒有來源
 * 資料的頻道也會寫零列，匯出途中使用者清除訊息時，剛刪掉的頻道會以
 * 全零的列留在清單與排名母體裡。
 * 彙總失敗記 log 後匯出現值，不讓單一頻道擋掉整份個資匯出。
 */
async function refreshLifetimeStats(
  viewerId: string,
  stat: LifetimeStatsRow
): Promise<LifetimeStatsRow> {
  try {
    const aggregated = await lifetimeStatsAggregator.aggregateStatsWithChannel(
      viewerId,
      stat.channelId
    );
    return aggregated ?? stat;
  } catch (error) {
    logger.warn(
      "DataExport",
      `全時段統計重新彙總失敗，改匯出現值 (viewer=${hashLogId(viewerId)})`,
      error
    );
    return stat;
  }
}

export async function generateLifetimeStatsJson(
  exportDir: string,
  viewerId: string,
  writer: ExportStreamWriter
): Promise<void> {
  const jsonPath = path.join(exportDir, "json", "lifetime-stats.json");
  const jsonStream = writer.create(jsonPath);
  try {
    await writer.writeLine(jsonStream, "[\n");

    let isFirst = true;
    let cursorId: string | undefined;

    while (true) {
      const batch = await prisma.viewerChannelLifetimeStats.findMany({
        where: { viewerId, ...(cursorId ? { id: { gt: cursorId } } : {}) },
        include: { channel: { select: { channelName: true } } },
        orderBy: { id: "asc" },
        take: 200,
      });

      if (batch.length === 0) {
        break;
      }

      for (const storedStat of batch) {
        const stat = await refreshLifetimeStats(viewerId, storedStat);
        const row = {
          channelName: stat.channel?.channelName,
          totalWatchTimeMinutes: stat.totalWatchTimeMinutes,
          totalSessions: stat.totalSessions,
          avgSessionMinutes: stat.avgSessionMinutes,
          totalMessages: stat.totalMessages,
          totalChatMessages: stat.totalChatMessages,
          totalSubscriptions: stat.totalSubscriptions,
          totalCheers: stat.totalCheers,
          totalBits: stat.totalBits,
          trackingStartedAt: stat.trackingStartedAt,
          trackingDays: stat.trackingDays,
          longestStreakDays: stat.longestStreakDays,
          currentStreakDays: stat.currentStreakDays,
          activeDaysLast30: stat.activeDaysLast30,
          activeDaysLast90: stat.activeDaysLast90,
          mostActiveMonth: stat.mostActiveMonth,
          mostActiveMonthCount: stat.mostActiveMonthCount,
          watchTimePercentile: stat.watchTimePercentile,
          messagePercentile: stat.messagePercentile,
          firstWatchedAt: stat.firstWatchedAt,
          lastWatchedAt: stat.lastWatchedAt,
          createdAt: stat.createdAt,
          updatedAt: stat.updatedAt,
        };

        await writer.writeLine(
          jsonStream,
          `${isFirst ? "" : ",\n"}${JSON.stringify(row, null, 2)}`
        );
        isFirst = false;
      }

      cursorId = batch[batch.length - 1]?.id;
      if (batch.length < 200) {
        break;
      }
    }

    await writer.writeLine(jsonStream, "\n]\n");
    await writer.end(jsonStream);
  } finally {
    jsonStream.destroy();
  }
}

// 使用者自訂版面是其自建內容，先前未匯出。
export async function generateDashboardLayoutsJson(
  exportDir: string,
  viewerId: string
): Promise<void> {
  const layouts = await prisma.viewerDashboardLayout.findMany({
    where: { viewerId },
    include: { channel: { select: { channelName: true } } },
    orderBy: { channelId: "asc" },
  });
  const rows = layouts.map((l) => ({
    channelName: l.channel?.channelName,
    layout: l.layout,
    updatedAt: l.updatedAt,
  }));
  await fs.promises.writeFile(
    path.join(exportDir, "json", "dashboard-layouts.json"),
    JSON.stringify(rows, null, 2)
  );
}

/**
 * 心跳與留言只建每日與全時段統計列、不補頻道摘要，摘要要等追蹤同步
 * 或每日 job 才重建。匯出前必須先刷新，否則首次觀看當天的頻道會缺列，
 * 或只有追蹤資料、沒有觀看紀錄，與同一份匯出的全時段統計矛盾。
 * 刷新失敗記 log 後匯出現值，不擋整份個資匯出。
 */
async function refreshChannelSummaries(viewerId: string): Promise<void> {
  try {
    await refreshViewerChannelSummaryForViewer(viewerId);
  } catch (error) {
    logger.warn(
      "DataExport",
      `頻道摘要刷新失敗，改匯出現值 (viewer=${hashLogId(viewerId)})`,
      error
    );
  }
}

// 頻道摘要含本人 lastWatched/總量；isLive/viewerCount 等頻道
// 即時快照不是本人資料，不匯出。
export async function generateChannelSummariesJson(
  exportDir: string,
  viewerId: string
): Promise<void> {
  await refreshChannelSummaries(viewerId);
  const summaries = await prisma.viewerChannelSummary.findMany({
    where: { viewerId },
    orderBy: { channelId: "asc" },
    select: {
      channelName: true,
      displayName: true,
      category: true,
      lastWatched: true,
      totalWatchMin: true,
      messageCount: true,
      isExternal: true,
      followedAt: true,
      updatedAt: true,
    },
  });
  const rows = summaries.map((row) => ({
    channelName: row.channelName,
    displayName: row.displayName,
    category: row.category,
    lastWatched: row.lastWatched,
    totalWatchMin: row.totalWatchMin,
    messageCount: row.messageCount,
    isExternal: row.isExternal,
    followedAt: row.followedAt,
    updatedAt: row.updatedAt,
  }));
  await fs.promises.writeFile(
    path.join(exportDir, "json", "channel-summaries.json"),
    JSON.stringify(rows, null, 2)
  );
}

/**
 * 帳號相關記錄。安全排除（README 明記）：refresh token family
 * 的 fid（會話識別碼）與 generation、Twitch access/refresh token 本體與
 * failureCount、export job 的 downloadPath（伺服器內部路徑）與
 * errorMessage（舊列可能含原始錯誤細節）。只匯出狀態與時間等本人記錄。
 */
export async function generateAccountRecordsJson(
  exportDir: string,
  viewerId: string,
  twitchUserId: string | null
): Promise<void> {
  const streamer = twitchUserId
    ? await prisma.streamer.findUnique({ where: { twitchUserId }, select: { id: true } })
    : null;
  const [deletionRequest, exportJobs, dataRetentionLogs, markers, sessions, tokens] =
    await Promise.all([
      prisma.deletionRequest.findUnique({
        where: { viewerId },
        select: {
          requestedAt: true,
          executionScheduledAt: true,
          status: true,
          executionStartedAt: true,
        },
      }),
      prisma.exportJob.findMany({
        where: { viewerId },
        orderBy: { createdAt: "asc" },
        select: { id: true, status: true, expiresAt: true, createdAt: true },
      }),
      prisma.dataRetentionLog.findMany({
        where: { viewerId },
        orderBy: { executedAt: "asc" },
        select: { action: true, reason: true, executedAt: true },
      }),
      prisma.viewerMessageClearMarker.findMany({
        where: { viewerId },
        orderBy: { clearedAt: "asc" },
        select: { channelId: true, clearedAt: true, createdAt: true },
      }),
      // raw SQL 比照 refresh-token-family.service 先例；明確只選時間欄，
      // fid/generation 不進匯出。
      prisma.$queryRaw<Array<Pick<RefreshTokenFamily, "createdAt" | "rotatedAt" | "expiresAt">>>`
        SELECT "createdAt", "rotatedAt", "expiresAt"
        FROM "refresh_token_families"
        WHERE "viewerId" = ${viewerId}
        ORDER BY "createdAt" ASC
      `,
      prisma.twitchToken.findMany({
        where: {
          OR: [{ viewerId }, ...(streamer ? [{ streamerId: streamer.id }] : [])],
        },
        orderBy: { createdAt: "asc" },
        select: {
          ownerType: true,
          scopes: true,
          status: true,
          expiresAt: true,
          lastValidatedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);
  // marker 無 channel relation（channelId null = 全部頻道），另查頻道名。
  const markerChannelIds = [
    ...new Set(markers.map((m) => m.channelId).filter((id): id is string => id !== null)),
  ];
  const markerChannels = markerChannelIds.length
    ? await prisma.channel.findMany({
        where: { id: { in: markerChannelIds } },
        select: { id: true, channelName: true },
      })
    : [];
  const channelNameById = new Map(markerChannels.map((c) => [c.id, c.channelName]));
  // 顯式映射欄位（不 passthrough select 結果）：select 日後加欄也不會
  // 默默把安全欄位帶進匯出，哨兵測試鎖得住。
  const records = {
    deletionRequest: deletionRequest
      ? {
          requestedAt: deletionRequest.requestedAt,
          executionScheduledAt: deletionRequest.executionScheduledAt,
          status: deletionRequest.status,
          executionStartedAt: deletionRequest.executionStartedAt,
        }
      : null,
    exportJobs: exportJobs.map((j) => ({
      id: j.id,
      status: j.status,
      expiresAt: j.expiresAt,
      createdAt: j.createdAt,
    })),
    dataRetentionLogs: dataRetentionLogs.map((l) => ({
      action: l.action,
      reason: l.reason,
      executedAt: l.executedAt,
    })),
    messageClearMarkers: markers.map((m) => ({
      channelName: m.channelId ? (channelNameById.get(m.channelId) ?? null) : null,
      clearedAt: m.clearedAt,
      createdAt: m.createdAt,
    })),
    loginSessions: sessions.map((row) => ({
      createdAt: row.createdAt,
      rotatedAt: row.rotatedAt,
      expiresAt: row.expiresAt,
    })),
    twitchAuthorizations: tokens.map((t) => ({
      ownerType: t.ownerType,
      scopes: t.scopes,
      status: t.status,
      expiresAt: t.expiresAt,
      lastValidatedAt: t.lastValidatedAt,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })),
  };
  await fs.promises.writeFile(
    path.join(exportDir, "json", "account-records.json"),
    JSON.stringify(records, null, 2)
  );
}
