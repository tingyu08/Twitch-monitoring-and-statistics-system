/**
 * Data Export 實況主身分資料（AEF #30）：登入同時建立 Viewer 與
 * Streamer 兩列、刪帳一併處理，匯出比照納入實況主側本人資料。
 * 排除（README 明記）：收到的 Cheer 明細（第三方 userName/message）、
 * 自己頻道 clip 的 creatorId/creatorName（第三方）、StreamMetric 與
 * ChannelHourlyStat（分鐘/小時級頻道聚合，每日聚合已匯出）。
 */
import { prisma } from "../db/prisma";
import * as fs from "fs";
import * as path from "path";
import type { ExportStreamWriter } from "./data-export.shared";

async function findStreamerId(twitchUserId: string | null): Promise<string | null> {
  if (!twitchUserId) return null;
  const streamer = await prisma.streamer.findUnique({
    where: { twitchUserId },
    select: { id: true },
  });
  return streamer?.id ?? null;
}

async function fetchStreamerExportData(streamerId: string, twitchUserId: string | null) {
  const [
    profile,
    channels,
    settingTemplates,
    subscriptionSnapshots,
    videos,
    clips,
    clipsCreated,
    cheerDailyAggs,
  ] = await Promise.all([
    prisma.streamer.findUnique({
      where: { id: streamerId },
      select: {
        id: true,
        twitchUserId: true,
        displayName: true,
        avatarUrl: true,
        email: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.channel.findMany({
      where: { streamerId },
      orderBy: { createdAt: "asc" },
      select: {
        twitchChannelId: true,
        channelName: true,
        channelUrl: true,
        isMonitored: true,
        source: true,
        createdAt: true,
        updatedAt: true,
        dailyStats: {
          orderBy: { date: "asc" },
          select: {
            date: true,
            streamSeconds: true,
            streamCount: true,
            avgViewers: true,
            peakViewers: true,
            subsTotal: true,
            subsDelta: true,
          },
        },
      },
    }),
    prisma.streamerSettingTemplate.findMany({
      where: { streamerId },
      orderBy: { createdAt: "asc" },
      select: {
        templateName: true,
        title: true,
        gameId: true,
        gameName: true,
        tags: true,
        language: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.subscriptionSnapshot.findMany({
      where: { streamerId },
      orderBy: { snapshotDate: "asc" },
      select: {
        snapshotDate: true,
        tier1Count: true,
        tier2Count: true,
        tier3Count: true,
        totalSubscribers: true,
        estimatedRevenue: true,
        createdAt: true,
      },
    }),
    prisma.video.findMany({
      where: { streamerId },
      orderBy: { publishedAt: "asc" },
      select: {
        twitchVideoId: true,
        title: true,
        description: true,
        url: true,
        thumbnailUrl: true,
        viewCount: true,
        duration: true,
        language: true,
        type: true,
        createdAt: true,
        publishedAt: true,
      },
    }),
    // 自己頻道的 clips：creatorId/creatorName 是第三方，不匯出。
    prisma.clip.findMany({
      where: { streamerId },
      orderBy: { createdAt: "asc" },
      select: {
        twitchClipId: true,
        videoId: true,
        gameId: true,
        title: true,
        url: true,
        embedUrl: true,
        thumbnailUrl: true,
        viewCount: true,
        duration: true,
        createdAt: true,
      },
    }),
    // 本人在他人頻道剪的 clip（creatorId = 本人 twitchUserId）。
    twitchUserId
      ? prisma.clip.findMany({
          where: { creatorId: twitchUserId, streamerId: { not: streamerId } },
          orderBy: { createdAt: "asc" },
          select: {
            twitchClipId: true,
            videoId: true,
            gameId: true,
            title: true,
            url: true,
            embedUrl: true,
            thumbnailUrl: true,
            viewCount: true,
            duration: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
    prisma.cheerDailyAgg.findMany({
      where: { streamerId },
      orderBy: { date: "asc" },
      select: { date: true, totalBits: true, eventCount: true, updatedAt: true },
    }),
  ]);
  return {
    profile,
    channels,
    settingTemplates,
    subscriptionSnapshots,
    videos,
    clips,
    clipsCreated,
    cheerDailyAggs,
  };
}

type StreamerExportData = Awaited<ReturnType<typeof fetchStreamerExportData>>;

function buildStreamerExport(data: StreamerExportData) {
  const {
    profile,
    channels,
    settingTemplates,
    subscriptionSnapshots,
    videos,
    clips,
    clipsCreated,
    cheerDailyAggs,
  } = data;
  // 顯式映射欄位（不 passthrough select 結果），理由同 account-records。
  const clipRow = (c: (typeof clips)[number]) => ({
    twitchClipId: c.twitchClipId,
    videoId: c.videoId,
    gameId: c.gameId,
    title: c.title,
    url: c.url,
    embedUrl: c.embedUrl,
    thumbnailUrl: c.thumbnailUrl,
    viewCount: c.viewCount,
    duration: c.duration,
    createdAt: c.createdAt,
  });
  return {
    profile: profile
      ? {
          id: profile.id,
          twitchUserId: profile.twitchUserId,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          email: profile.email,
          createdAt: profile.createdAt,
          updatedAt: profile.updatedAt,
        }
      : null,
    channels: channels.map((c) => ({
      twitchChannelId: c.twitchChannelId,
      channelName: c.channelName,
      channelUrl: c.channelUrl,
      isMonitored: c.isMonitored,
      source: c.source,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      dailyStats: c.dailyStats.map((d) => ({
        date: d.date,
        streamSeconds: d.streamSeconds,
        streamCount: d.streamCount,
        avgViewers: d.avgViewers,
        peakViewers: d.peakViewers,
        subsTotal: d.subsTotal,
        subsDelta: d.subsDelta,
      })),
    })),
    settingTemplates: settingTemplates.map((t) => ({
      templateName: t.templateName,
      title: t.title,
      gameId: t.gameId,
      gameName: t.gameName,
      tags: t.tags,
      language: t.language,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })),
    subscriptionSnapshots: subscriptionSnapshots.map((row) => ({
      snapshotDate: row.snapshotDate,
      tier1Count: row.tier1Count,
      tier2Count: row.tier2Count,
      tier3Count: row.tier3Count,
      totalSubscribers: row.totalSubscribers,
      estimatedRevenue: row.estimatedRevenue,
      createdAt: row.createdAt,
    })),
    videos: videos.map((v) => ({
      twitchVideoId: v.twitchVideoId,
      title: v.title,
      description: v.description,
      url: v.url,
      thumbnailUrl: v.thumbnailUrl,
      viewCount: v.viewCount,
      duration: v.duration,
      language: v.language,
      type: v.type,
      createdAt: v.createdAt,
      publishedAt: v.publishedAt,
    })),
    clips: clips.map(clipRow),
    clipsCreatedByMe: clipsCreated.map(clipRow),
    cheerDailyAggs: cheerDailyAggs.map((row) => ({
      date: row.date,
      totalBits: row.totalBits,
      eventCount: row.eventCount,
      updatedAt: row.updatedAt,
    })),
  };
}

export async function generateStreamerJson(
  exportDir: string,
  twitchUserId: string | null
): Promise<void> {
  const streamerId = await findStreamerId(twitchUserId);
  const jsonPath = path.join(exportDir, "json", "streamer.json");
  if (!streamerId) {
    await fs.promises.writeFile(jsonPath, JSON.stringify(null, null, 2));
    return;
  }
  const data = buildStreamerExport(await fetchStreamerExportData(streamerId, twitchUserId));
  await fs.promises.writeFile(jsonPath, JSON.stringify(data, null, 2));
}

/** 自己頻道的直播場次（串流；逐頻道 (startedAt, id) keyset 對齊索引）。 */
export async function generateStreamSessionsJson(
  exportDir: string,
  twitchUserId: string | null,
  writer: ExportStreamWriter
): Promise<void> {
  const streamerId = await findStreamerId(twitchUserId);
  const channels = streamerId
    ? await prisma.channel.findMany({
        where: { streamerId },
        select: { id: true, channelName: true },
      })
    : [];
  const stream = writer.create(path.join(exportDir, "json", "stream-sessions.json"));
  try {
    await writer.writeLine(stream, "[\n");
    let isFirst = true;
    for (const channel of channels) {
      let cursor: { startedAt: Date; id: string } | undefined;
      while (true) {
        const batch = await prisma.streamSession.findMany({
          where: {
            channelId: channel.id,
            ...(cursor
              ? {
                  OR: [
                    { startedAt: { gt: cursor.startedAt } },
                    { startedAt: cursor.startedAt, id: { gt: cursor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ startedAt: "asc" }, { id: "asc" }],
          take: 200,
          select: {
            id: true,
            twitchStreamId: true,
            startedAt: true,
            endedAt: true,
            durationSeconds: true,
            title: true,
            category: true,
            avgViewers: true,
            peakViewers: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        if (batch.length === 0) break;
        for (const session of batch) {
          const { id: _id, ...rest } = session;
          await writer.writeLine(
            stream,
            `${isFirst ? "" : ",\n"}${JSON.stringify({ channelName: channel.channelName, ...rest }, null, 2)}`
          );
          isFirst = false;
        }
        cursor = batch[batch.length - 1];
        if (batch.length < 200) break;
      }
    }
    await writer.writeLine(stream, "\n]\n");
    await writer.end(stream);
  } finally {
    stream.destroy();
  }
}
