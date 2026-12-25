/**
 * Message Clear Service（WG / ARC-1）
 * 清除 viewer 訊息與衍生統計的交易邏輯，自 viewer-privacy.controller
 * 移出。放 src/services：account-deletion.service 有同一套「寫清除
 * 標記＋分批刪」，未來共用時 services 不可 import modules。
 */

import { Prisma } from "@prisma/client";
import * as fs from "fs";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { cacheManager } from "../utils/cache-manager";
import { ExportJobStatus } from "../types/db-values";

// 資料已刪，清快取失敗只 warn 不回 500。
const invalidateViewerCache = async (viewerId: string): Promise<void> => {
  try {
    await cacheManager.invalidateTag(`viewer:${viewerId}`);
  } catch (error) {
    logger.warn("ViewerPrivacy", "清除訊息後失效 viewer 快取失敗", error);
  }
};

/**
 * 清除訊息必須連衍生統計一起清，否則 lifetime
 * totalMessages（upsert 預設不下降）、daily_stats messageCount、
 * summary messageCount 永久停在舊值，頻道詳情與追蹤列表仍顯示已刪訊息數。
 * 全部在同一 tx 集合式完成（每表一條以 viewerId 為索引的語句）：
 * - 開頭 FOR UPDATE 鎖 viewer 列，與訊息 flush / replaceDay 的 FOR SHARE
 *   互斥序列化，避免清除中途新訊息 commit 後被歸零或 aggs 被重建復活；
 *   刪帳 UPDATE viewers 也一併序列化。只 UPDATE/DELETE 既有列，不需資格鎖。
 * - lifetime 五個訊息欄位 + messagePercentile 歸零（0 是 PERCENT_RANK
 *   最小值的精確結果）；daily messageCount/emoteCount 歸零並更新
 *   updatedAt，增量 job 隔天重算 trackingDays/streak/activeDays（直接覆寫
 *   可下降）；純聊天日（watchSeconds=0）與純聊天配對列直接刪除。
 * - source='chat' 的 watchSeconds 是聊天推估觀看時間，是否屬訊息衍生
 *   待產品決定，本次不動。
 */
export const clearMessageData = async (
  viewerId: string,
  channelId?: string
): Promise<{ messages: number; aggregations: number }> => {
  const scope = channelId ? { viewerId, channelId } : { viewerId };

  // 預刪前先短 tx 鎖 viewer 寫清除標記。否則預刪已
  // commit、後段 tx 失敗（或多批刪除中途）時標記不存在，watch-time
  // 重算讀殘缺訊息且無標記不走 GREATEST，當日時數被永久覆寫偏低。
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`
      SELECT id FROM viewers WHERE id = ${viewerId}::text FOR UPDATE
    `);
      await tx.$executeRaw(Prisma.sql`
      INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt", "createdAt")
      VALUES (gen_random_uuid()::text, ${viewerId}::text, ${channelId ?? null}::text, clock_timestamp(), clock_timestamp())
    `);
    },
    { maxWait: 6000, timeout: 15000 }
  );

  // 訊息量最大（90 天），先在 tx 外分批刪，避免 FOR UPDATE
  // 鎖住 viewer 列期間卡住全站聊天/心跳 flush（它們 FOR SHARE 等這把鎖）。
  // 預刪期間新 flush 的訊息由下方短 tx 的 deleteMany 收尾，序列化不變。
  let preDeleted = 0;
  for (;;) {
    const deleted = await prisma.$executeRaw(Prisma.sql`
      DELETE FROM viewer_channel_messages
      WHERE id IN (
        SELECT id FROM viewer_channel_messages
        WHERE "viewerId" = ${viewerId}::text
        ${channelId ? Prisma.sql`AND "channelId" = ${channelId}::text` : Prisma.empty}
        LIMIT 5000
      )
    `);
    preDeleted += deleted;
    if (deleted < 5000) break;
  }

  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM viewers WHERE id = ${viewerId}::text FOR UPDATE
      `);

      // 寫清除標記擋緩衝舊訊息寫回（見 schema 說明）。
      // clearedAt 用 clock_timestamp（FOR UPDATE 之後的實際時刻，now
      // 是 tx 開始時刻會漏掉等鎖期間的訊息）；順刪該 viewer 7 天前 marker。
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt", "createdAt")
        VALUES (gen_random_uuid()::text, ${viewerId}::text, ${channelId ?? null}::text, clock_timestamp(), clock_timestamp())
      `);
      await tx.$executeRaw(Prisma.sql`
        DELETE FROM viewer_message_clear_markers
        WHERE "viewerId" = ${viewerId}::text
          AND "clearedAt" < clock_timestamp() - INTERVAL '7 days'
      `);

      const deletedMessages = await tx.viewerChannelMessage.deleteMany({ where: scope });
      const deletedAggs = await tx.viewerChannelMessageDailyAgg.deleteMany({ where: scope });

      await tx.viewerChannelLifetimeStats.updateMany({
        where: scope,
        data: {
          totalMessages: 0,
          totalChatMessages: 0,
          totalSubscriptions: 0,
          totalCheers: 0,
          totalBits: 0,
          messagePercentile: 0,
        },
      });
      // 只更新有訊息計數的 daily 列（FI 全列更新太重且
      // updatedAt 有索引不能 HOT）；FI 的「純聊天日刪除後無列被更新」改由
      // 下方每配對碰最新一列推動 updatedAt，增量 job 一樣挑得到。
      await tx.viewerChannelDailyStat.updateMany({
        where: { ...scope, OR: [{ messageCount: { gt: 0 } }, { emoteCount: { gt: 0 } }] },
        data: { messageCount: 0, emoteCount: 0 },
      });
      await tx.viewerChannelDailyStat.deleteMany({
        where: { ...scope, watchSeconds: 0 },
      });
      await tx.$executeRaw(Prisma.sql`
        UPDATE viewer_channel_daily_stats SET "updatedAt" = CURRENT_TIMESTAMP
        WHERE id IN (
          SELECT DISTINCT ON ("channelId") id FROM viewer_channel_daily_stats
          WHERE "viewerId" = ${viewerId}::text
          ${channelId ? Prisma.sql`AND "channelId" = ${channelId}::text` : Prisma.empty}
          ORDER BY "channelId", date DESC
        )
      `);
      await tx.viewerChannelLifetimeStats.deleteMany({
        where: { ...scope, totalWatchTimeMinutes: 0, totalSessions: 0 },
      });
      await tx.viewerChannelSummary.updateMany({
        where: scope,
        data: { messageCount: 0 },
      });

      // 既有匯出 ZIP 含已刪資料，一併失效（commit 後刪檔）
      // 先鎖列，避免完成更新插在 findMany 與 updateMany 之間漏刪檔
      await tx.$queryRaw`SELECT id FROM "export_jobs" WHERE "viewerId" = ${viewerId} FOR UPDATE`;
      const exportJobs = await tx.exportJob.findMany({
        where: { viewerId, status: { in: ["completed", "processing"] } },
        select: { id: true, downloadPath: true },
      });
      if (exportJobs.length > 0) {
        await tx.exportJob.updateMany({
          where: { id: { in: exportJobs.map((j) => j.id) } },
          data: {
            status: ExportJobStatus.EXPIRED,
            downloadPath: null,
            errorMessage: "資料已清除，請重新匯出",
          },
        });
      }

      return {
        messages: deletedMessages.count,
        aggregations: deletedAggs.count,
        exportPaths: exportJobs.map((j) => j.downloadPath).filter((p): p is string => Boolean(p)),
      };
    },
    { maxWait: 6000, timeout: 15000 }
  );

  for (const exportPath of result.exportPaths) {
    await fs.promises.unlink(exportPath).catch((): void => undefined);
  }
  // 清除後清 viewer tag 快取，否則 msgstats/BFF 等衍生統計在 TTL 內
  // 仍回傳已刪除資料（原 controller 兩呼叫端成功後立刻呼叫，併入此處）。
  await invalidateViewerCache(viewerId);
  return { messages: preDeleted + result.messages, aggregations: result.aggregations };
};
