import { Prisma } from "@prisma/client";
import { z } from "zod";

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../utils/cache-manager";
import { ChannelSource } from "../types/db-values";
import { isSummarySchemaNotReadyError } from "./viewer-summary.errors";
import { parseRawRows } from "../db/raw-rows";
import {
  viewerChannelSummaryRowSchema,
  type FollowedChannelResult,
  type ViewerChannelSummaryRow,
} from "./viewer-summary.types";

const dailyWatchAggregateRowSchema = z.object({
  channelId: z.string(),
  dailyWatchMin: z.number(),
  // ISO 字串（JSON 快取 L1/Redis 型別一致）；null = 無正秒數列
  dailyLastWatched: z.string().nullable(),
});
type DailyWatchAggregateRow = z.infer<typeof dailyWatchAggregateRowSchema>;

/**
 * daily 全歷史加總拆成獨立快取，只掛 viewer tag。
 * 原本加總嵌在清單查詢裡，清單快取被 VIEWER_CHANNELS tag 清掉（開關台/
 * 換遊戲/換場）就重跑全歷史 SUM；拆開後直播狀態變動不再觸發加總，
 * 只在 viewer 資料變動（extension 上報、訊息 flush、隱私清除、刪帳皆清
 * viewer tag）或 TTL 到期時重算。少數寫入路徑（如 watch-time 心跳）
 * 本來就不清 tag、靠清單 TTL 兜底；加總快取同 TTL，最壞陳舊由約
 * 3 分鐘變約 6 分鐘。daily 為唯一權威來源（拆欄、有效值取較大），
 * 但 lifetime/summary 仍增量同步、歷史偏高待全量重算，讀取面
 * 維持 GREATEST 三方取大。
 * 不用「只算近期頻道」過濾：lifetime 不保證 ≥ daily 加總（心跳
 * 逐日 floor、推算下修同步時點），跳過舊頻道會讓顯示倒退；
 * 且無 (viewerId, updatedAt) 索引，找近期頻道與全加總同成本。
 * watchSeconds > 0 過濾與原 SQL 的 MAX(date) FILTER 等價，SUM 排除
 * 0 秒列不影響總和（寫入端皆 clamp ≥ 0）。
 */
async function getDailyWatchAggregate(viewerId: string): Promise<DailyWatchAggregateRow[]> {
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);
  return cacheManager.getOrSetWithTags(
    `viewer:${viewerId}:daily_watch`,
    async () => {
      const rows = await prisma.viewerChannelDailyStat.groupBy({
        by: ["channelId"],
        where: { viewerId, watchSeconds: { gt: 0 } },
        _sum: { watchSeconds: true },
        _max: { date: true },
      });
      return rows.map((row) => ({
        channelId: row.channelId,
        // 與 Int 欄位一致 FLOOR 取整分鐘，避免四捨五入偏高 1 分鐘
        dailyWatchMin: Math.floor((row._sum.watchSeconds ?? 0) / 60),
        dailyLastWatched: row._max.date ? row._max.date.toISOString() : null,
      }));
    },
    ttl,
    [`viewer:${viewerId}`],
    { schema: z.array(dailyWatchAggregateRowSchema) }
  );
}

export async function fetchSummaryRows(viewerId: string): Promise<ViewerChannelSummaryRow[]> {
  const dailyWatch = await getDailyWatchAggregate(viewerId);
  try {
    // 加總結果以 VALUES 餵回原查詢，GREATEST/來源聯集語意不動；
    // 空陣列用 WHERE false 的型別化空集合
    const dailyWatchCte =
      dailyWatch.length > 0
        ? Prisma.sql`daily_watch("channelId", "dailyWatchMin", "dailyLastWatched") AS (
            VALUES ${Prisma.join(
              dailyWatch.map(
                (row) =>
                  Prisma.sql`(${row.channelId}::text, ${row.dailyWatchMin}::int, ${row.dailyLastWatched}::timestamp)`
              )
            )}
          )`
        : Prisma.sql`daily_watch AS (
            SELECT NULL::text AS "channelId", 0 AS "dailyWatchMin",
                   NULL::timestamp AS "dailyLastWatched"
            WHERE false
          )`;
    return parseRawRows(
      "viewer-channel-summary-rows",
      viewerChannelSummaryRowSchema,
      await prisma.$queryRaw(Prisma.sql`
      WITH ${dailyWatchCte},
      follow_rows AS (
        SELECT "channelId", "followedAt"
        FROM user_follows
        WHERE "userId" = ${viewerId} AND "userType" = 'viewer'
      ),
      -- 心跳/留言只建 daily/lifetime 列、不補 summary 列；
      -- 讀取端以來源聯集補齊，否則已有 summary 的觀眾新觀看/留言頻道
      -- 要等追蹤同步或每日 job 重建摘要才會出現（清快取也沒用）。
      merged_channels AS (
        SELECT "channelId" FROM viewer_channel_summary WHERE "viewerId" = ${viewerId}
        UNION
        SELECT "channelId" FROM viewer_channel_lifetime_stats WHERE "viewerId" = ${viewerId}
        UNION
        SELECT "channelId" FROM daily_watch
        UNION
        SELECT "channelId" FROM follow_rows
      )
      SELECT
        ${viewerId}::text AS "viewerId",
        mc."channelId",
        c."twitchChannelId",
        c."channelName",
        COALESCE(s."displayName", vcs."displayName", c."channelName") AS "displayName",
        COALESCE(s."avatarUrl", vcs."avatarUrl", '') AS "avatarUrl",
        c."currentGameName" AS category, -- 直播欄位只讀 channels（vcs 分支因 FK 不可達）
        c."isLive",
        c."currentViewerCount" AS "viewerCount",
        c."currentStreamStartedAt" AS "streamStartedAt",
        GREATEST(l."lastWatchedAt", vcs."lastWatched", dw."dailyLastWatched") AS "lastWatched", -- TR
        GREATEST(
          COALESCE(l."totalWatchTimeMinutes", 0),
          COALESCE(dw."dailyWatchMin", 0),
          COALESCE(vcs."totalWatchMin", 0)
        )::int AS "totalWatchMin",
        COALESCE(l."totalMessages", vcs."messageCount", 0) AS "messageCount",
        COALESCE(vcs."isExternal", c.source = 'external', false) AS "isExternal",
        COALESCE(f."followedAt", vcs."followedAt") AS "followedAt",
        COALESCE(vcs."updatedAt", CURRENT_TIMESTAMP) AS "updatedAt"
      FROM merged_channels mc
      LEFT JOIN viewer_channel_summary vcs
        ON vcs."viewerId" = ${viewerId} AND vcs."channelId" = mc."channelId"
      JOIN channels c ON c.id = mc."channelId" --daily 快取可能指向已刪頻道，JOIN 擋掉名稱 null 的列
      LEFT JOIN streamers s ON s.id = c."streamerId"
      LEFT JOIN viewer_channel_lifetime_stats l
        ON l."viewerId" = ${viewerId} AND l."channelId" = mc."channelId"
      LEFT JOIN daily_watch dw ON dw."channelId" = mc."channelId"
      LEFT JOIN follow_rows f ON f."channelId" = mc."channelId"
    `)
    );
  } catch (error) {
    //只有 schema 未就緒（summary 表/欄位不存在）才回退重建；
    // 連線/逾時/未知錯誤若也當未就緒，會無聲跑更重的來源重建（同樣打 DB
    // 多半再失敗）且只記 debug 掩蓋故障。非未就緒直接往外丟，由
    // getFollowedChannels 外層記 error 並回傳錯誤。
    if (isSummarySchemaNotReadyError(error)) {
      logger.debug("ViewerService", "viewer_channel_summary 尚未就緒，改用來源查詢回退", error);
      return [];
    }
    throw error;
  }
}

function toIsoStringOrNull(value: Date | string | null): string | null {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return date.toISOString();
}

export async function buildFollowedChannelsFromSource(
  viewerId: string
): Promise<FollowedChannelResult[]> {
  // hasActiveSession 是 COALESCE(1,0) 整數、其餘 boolean/timestamp 照欄位型別。
  const sourceRowSchema = z.object({
    id: z.string(),
    channelName: z.string(),
    isLive: z.boolean(),
    hasActiveSession: z.number(),
    currentViewerCount: z.number().nullable(),
    currentStreamStartedAt: z.date().nullable(),
    currentGameName: z.string().nullable(),
    source: z.string(),
    displayName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    totalWatchTimeMinutes: z.number().nullable(),
    totalMessages: z.number().nullable(),
    lastWatchedAt: z.date().nullable(),
    followedAt: z.date().nullable(),
  });

  const rows = parseRawRows(
    "followed-channels-source-rows",
    sourceRowSchema,
    await prisma.$queryRaw(Prisma.sql`
    WITH stat_rows AS (
      SELECT "channelId", "totalWatchTimeMinutes", "totalMessages", "lastWatchedAt"
      FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = ${viewerId}
    ),
    daily_watch AS (
      -- FLOOR 取整分鐘，寫入 Int 欄位時不再被四捨五入
      SELECT "channelId", FLOOR(SUM("watchSeconds")::float8 / 60)::int AS "dailyWatchMin",
             MAX(date) FILTER (WHERE "watchSeconds" > 0) AS "dailyLastWatched"
      FROM viewer_channel_daily_stats
      WHERE "viewerId" = ${viewerId}
      GROUP BY "channelId"
    ),
    follow_rows AS (
      SELECT "channelId", "followedAt"
      FROM user_follows
      WHERE "userId" = ${viewerId} AND "userType" = 'viewer'
    ),
    merged_channels AS (
      SELECT "channelId" FROM stat_rows
      UNION
      SELECT "channelId" FROM daily_watch
      UNION
      SELECT "channelId" FROM follow_rows
    ),
    active_sessions AS (
      SELECT "channelId", 1 AS "hasActiveSession"
      FROM stream_sessions
      WHERE "endedAt" IS NULL
        AND "channelId" IN (SELECT "channelId" FROM merged_channels)
      GROUP BY "channelId"
    )
    SELECT
      c.id,
      c."channelName",
      c."isLive",
      COALESCE(a."hasActiveSession", 0) AS "hasActiveSession",
      c."currentViewerCount",
      c."currentStreamStartedAt",
      c."currentGameName",
      c.source,
      s."displayName",
      s."avatarUrl",
      GREATEST(COALESCE(st."totalWatchTimeMinutes", 0), COALESCE(dw."dailyWatchMin", 0)) AS "totalWatchTimeMinutes",
      st."totalMessages",
      GREATEST(st."lastWatchedAt", dw."dailyLastWatched") AS "lastWatchedAt", -- TR
      f."followedAt"
    FROM merged_channels mc
    JOIN channels c ON c.id = mc."channelId"
    LEFT JOIN streamers s ON s.id = c."streamerId"
    LEFT JOIN stat_rows st ON st."channelId" = c.id
    LEFT JOIN daily_watch dw ON dw."channelId" = c.id
    LEFT JOIN follow_rows f ON f."channelId" = c.id
    LEFT JOIN active_sessions a ON a."channelId" = c.id
    ORDER BY COALESCE(st."lastWatchedAt", f."followedAt", c."updatedAt") DESC
  `)
  );

  return rows.map((row) => {
    const displayName = row.displayName || row.channelName;
    const avatarUrl =
      row.avatarUrl ||
      `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=6366f1&color=fff&size=150`;

    return {
      id: row.id,
      channelName: row.channelName,
      displayName,
      avatarUrl,
      category: row.currentGameName || "Uncategorized",
      isLive: Boolean(row.isLive) || Boolean(row.hasActiveSession),
      viewerCount: row.currentViewerCount ?? null,
      streamStartedAt: toIsoStringOrNull(row.currentStreamStartedAt),
      followedAt: toIsoStringOrNull(row.followedAt),
      tags: ["中文", "遊戲"],
      lastWatched: toIsoStringOrNull(row.lastWatchedAt),
      totalWatchMinutes: row.totalWatchTimeMinutes ?? 0,
      messageCount: row.totalMessages ?? 0,
      isExternal: row.source === ChannelSource.EXTERNAL,
    };
  });
}
