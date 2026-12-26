/**
 * Data Export 每日統計串流檔案生成（自 data-export.service 拆出）。
 */
import { toUtcDateKey } from "../utils/iso-date";
import { prisma } from "../db/prisma";
import * as path from "path";
import type { ExportStreamWriter } from "./data-export.shared";

export async function generateDailyStatsFiles(
  exportDir: string,
  viewerId: string,
  writer: ExportStreamWriter
): Promise<void> {
  const jsonPath = path.join(exportDir, "json", "watch-time-stats.json");
  const csvPath = path.join(exportDir, "csv", "watch-time-daily.csv");
  const jsonStream = writer.create(jsonPath);
  const csvStream = writer.create(csvPath);
  try {
    await writer.writeLine(jsonStream, "[\n");
    await writer.writeLine(
      csvStream,
      "\ufeff日期,頻道,觀看秒數,觀看分鐘,留言數,表情數,實測秒數,推估秒數\n"
    );

    let isFirst = true;
    let cursorId: string | undefined;

    while (true) {
      const batch = await prisma.viewerChannelDailyStat.findMany({
        where: { viewerId, ...(cursorId ? { id: { gt: cursorId } } : {}) },
        include: { channel: { select: { channelName: true } } },
        orderBy: { id: "asc" },
        take: 200,
      });

      if (batch.length === 0) break;

      for (const stat of batch) {
        const jsonRow = {
          date: stat.date,
          channelName: stat.channel?.channelName,
          watchSeconds: stat.watchSeconds,
          measuredWatchSeconds: stat.measuredWatchSeconds,
          estimatedWatchSeconds: stat.estimatedWatchSeconds,
          messageCount: stat.messageCount,
          emoteCount: stat.emoteCount,
          source: stat.source,
          createdAt: stat.createdAt,
          updatedAt: stat.updatedAt,
        };

        await writer.writeLine(
          jsonStream,
          `${isFirst ? "" : ",\n"}${JSON.stringify(jsonRow, null, 2)}`
        );
        isFirst = false;

        await writer.writeLine(
          csvStream,
          `${toUtcDateKey(stat.date)},${stat.channel?.channelName || ""},${
            stat.watchSeconds
          },${Math.round(stat.watchSeconds / 60)},${stat.messageCount},${stat.emoteCount},${stat.measuredWatchSeconds},${stat.estimatedWatchSeconds}\n`
        );
      }

      const lastStat = batch[batch.length - 1];
      if (!lastStat) break;
      cursorId = lastStat.id;
    }

    await writer.writeLine(jsonStream, "\n]");
    await writer.end(jsonStream);
    await writer.end(csvStream);
  } finally {
    jsonStream.destroy();
    csvStream.destroy();
  }
}

export async function generateMessageAggFiles(
  exportDir: string,
  viewerId: string,
  writer: ExportStreamWriter
): Promise<void> {
  const jsonPath = path.join(exportDir, "json", "message-stats.json");
  const csvPath = path.join(exportDir, "csv", "messages-daily.csv");
  const jsonStream = writer.create(jsonPath);
  const csvStream = writer.create(csvPath);
  try {
    await writer.writeLine(jsonStream, "[\n");
    await writer.writeLine(
      csvStream,
      "\ufeff日期,頻道,總留言數,聊天訊息,訂閱,Cheer,禮物訂閱,Raid,Bits數\n"
    );

    let isFirst = true;
    // 聚合 job 每小時 replaceDay 會刪除重建當日列（換新 uuid），
    // 用 id cursor 時游標列被刪會讓 Prisma 回空/錯位，且新 id 排序不定會漏列或重複。
    // 改依穩定唯一鍵做 keyset 分頁。
    // 排序/游標改為 (channelId, date)，對齊唯一索引
    // (viewerId, channelId, date)；原 (date, channelId) 用不到索引，每頁都要全掃排序。
    let lastKey: { channelId: string; date: Date } | undefined;

    while (true) {
      const batch = await prisma.viewerChannelMessageDailyAgg.findMany({
        where: lastKey
          ? {
              viewerId,
              OR: [
                { channelId: { gt: lastKey.channelId } },
                { channelId: lastKey.channelId, date: { gt: lastKey.date } },
              ],
            }
          : { viewerId },
        include: { channel: { select: { channelName: true } } },
        orderBy: [{ channelId: "asc" }, { date: "asc" }],
        take: 200,
      });

      if (batch.length === 0) break;

      for (const agg of batch) {
        const jsonRow = {
          date: agg.date,
          channelName: agg.channel?.channelName,
          totalMessages: agg.totalMessages,
          chatMessages: agg.chatMessages,
          subscriptions: agg.subscriptions,
          cheers: agg.cheers,
          giftSubs: agg.giftSubs,
          raids: agg.raids,
          totalBits: agg.totalBits,
        };

        await writer.writeLine(
          jsonStream,
          `${isFirst ? "" : ",\n"}${JSON.stringify(jsonRow, null, 2)}`
        );
        isFirst = false;

        await writer.writeLine(
          csvStream,
          `${toUtcDateKey(agg.date)},${agg.channel?.channelName || ""},${
            agg.totalMessages
          },${agg.chatMessages},${agg.subscriptions},${agg.cheers},${agg.giftSubs},${agg.raids},${
            agg.totalBits || 0
          }\n`
        );
      }

      const last = batch[batch.length - 1];
      if (!last) break;
      lastKey = { channelId: last.channelId, date: last.date };
    }

    await writer.writeLine(jsonStream, "\n]");
    await writer.end(jsonStream);
    await writer.end(csvStream);
  } finally {
    jsonStream.destroy();
    csvStream.destroy();
  }
}

/**
 * 逐則互動事件與擴充功能觀看段落串流匯出。聊天內文/badges/
 * emotes 從不落地（viewer-message.repository 固定寫空值），故只匯出
 * 頻道/類型/時間/bits；dedup key 為內部去重識別碼，不匯出。
 * 分頁逐頻道做 (timestamp, id) keyset，對齊 (viewerId, channelId,
 * timestamp) 索引；三層 OR 跨頻道 keyset 會讓每頁重掃（Claude 辯論）。
 */
async function streamPerChannelEvents<T extends { id: string }>(input: {
  exportDir: string;
  fileName: string;
  writer: ExportStreamWriter;
  channelIds: string[];
  fetchBatch: (channelId: string, cursor: T | undefined) => Promise<T[]>;
  toRow: (row: T) => unknown;
}): Promise<void> {
  const stream = input.writer.create(path.join(input.exportDir, "json", input.fileName));
  try {
    await input.writer.writeLine(stream, "[\n");
    let isFirst = true;
    for (const channelId of input.channelIds) {
      let cursor: T | undefined;
      while (true) {
        const batch = await input.fetchBatch(channelId, cursor);
        if (batch.length === 0) break;
        for (const row of batch) {
          await input.writer.writeLine(
            stream,
            `${isFirst ? "" : ",\n"}${JSON.stringify(input.toRow(row), null, 2)}`
          );
          isFirst = false;
        }
        cursor = batch[batch.length - 1];
        if (batch.length < 200) break;
      }
    }
    await input.writer.writeLine(stream, "\n]\n");
    await input.writer.end(stream);
  } finally {
    stream.destroy();
  }
}

interface MessageEventRow {
  id: string;
  timestamp: Date;
  messageType: string;
  bitsAmount: number | null;
  createdAt: Date;
  channel: { channelName: string } | null;
}

interface HeartbeatRow {
  id: string;
  heartbeatTimestamp: Date;
  durationSeconds: number;
  createdAt: Date;
  channel: { channelName: string } | null;
}

export async function generateMessageEventsJson(
  exportDir: string,
  viewerId: string,
  writer: ExportStreamWriter
): Promise<void> {
  const groups = await prisma.viewerChannelMessage.groupBy({
    by: ["channelId"],
    where: { viewerId },
  });
  await streamPerChannelEvents<MessageEventRow>({
    exportDir,
    fileName: "message-events.json",
    writer,
    channelIds: groups.map((g) => g.channelId),
    fetchBatch: (channelId, cursor) =>
      prisma.viewerChannelMessage.findMany({
        where: {
          viewerId,
          channelId,
          ...(cursor
            ? {
                OR: [
                  { timestamp: { gt: cursor.timestamp } },
                  { timestamp: cursor.timestamp, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        include: { channel: { select: { channelName: true } } },
        orderBy: [{ timestamp: "asc" }, { id: "asc" }],
        take: 200,
      }),
    toRow: (row) => ({
      channelName: row.channel?.channelName,
      messageType: row.messageType,
      timestamp: row.timestamp,
      bitsAmount: row.bitsAmount,
      createdAt: row.createdAt,
    }),
  });
}

export async function generateExtensionHeartbeatsJson(
  exportDir: string,
  viewerId: string,
  writer: ExportStreamWriter
): Promise<void> {
  const groups = await prisma.extensionHeartbeatDedup.groupBy({
    by: ["channelId"],
    where: { viewerId },
  });
  await streamPerChannelEvents<HeartbeatRow>({
    exportDir,
    fileName: "extension-heartbeats.json",
    writer,
    channelIds: groups.map((g) => g.channelId),
    fetchBatch: (channelId, cursor) =>
      prisma.extensionHeartbeatDedup.findMany({
        where: {
          viewerId,
          channelId,
          ...(cursor
            ? {
                OR: [
                  { heartbeatTimestamp: { gt: cursor.heartbeatTimestamp } },
                  { heartbeatTimestamp: cursor.heartbeatTimestamp, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        include: { channel: { select: { channelName: true } } },
        orderBy: [{ heartbeatTimestamp: "asc" }, { id: "asc" }],
        take: 200,
      }),
    toRow: (row) => ({
      channelName: row.channel?.channelName,
      heartbeatTimestamp: row.heartbeatTimestamp,
      durationSeconds: row.durationSeconds,
      createdAt: row.createdAt,
    }),
  });
}
