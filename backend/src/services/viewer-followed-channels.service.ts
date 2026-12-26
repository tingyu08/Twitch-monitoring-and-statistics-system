// 追蹤頻道清單服務。原在 modules/viewer，因 auth 模組登入/預熱
// 也要用，搬到 services 層解除 auth 與 viewer 模組互相依賴；
// viewer.service facade re-export 維持既有呼叫端。
import { logger } from "../utils/logger";
import { hashLogId } from "../utils/log-hash";
import { prisma } from "../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../utils/cache-manager";
import { CacheTags } from "../constants";
import { persistSummaryRows } from "./viewer-summary-persistence.repository";
import {
  buildFollowedChannelsFromSource,
  fetchSummaryRows,
} from "./viewer-summary-read.repository";
import { scheduleSummaryStatsSync } from "./viewer-summary-refresh.service";
import { applyLiveSnapshot } from "./viewer-live-snapshot.service";
import { z } from "zod";
import {
  followedChannelSchema,
  type FollowedChannelResult as FollowedChannel,
  type ViewerChannelSummaryRow,
} from "./viewer-summary.types";

/**
 * 清單回傳上限。Twitch 追蹤上限 2000，另加
 * 觀看歷史餘裕取 3000；前端搜尋/分頁靠整份清單，不做分頁合約
 * 變更，超限截斷（live 優先排序後）並由 controller 標 X-Truncated。
 */
export const MAX_FOLLOWED_CHANNELS_RETURNED = 3000;

/**
 * 獲取觀看者追蹤的所有頻道 (合併自 Twitch Follows 和 觀看歷史)
 *
 * 每人快取只存靜態/統計欄位（直播欄位為填入當下值，僅作
 * 快照查詢失敗時兜底）；回傳前疊加全站直播快照再排序，開關台
 * 只清快照 tag、不再清所有觀眾清單。
 */
export interface FollowedChannelsOptions {
  /** 只回直播中頻道（前端輪詢用）；排序後過濾、再套回傳上限 */
  liveOnly?: boolean;
}

export async function getFollowedChannels(
  viewerId: string,
  options?: FollowedChannelsOptions
): Promise<FollowedChannel[]> {
  const cacheKey = `viewer:${viewerId}:channels_list`;

  // 使用後端快取 + 物化摘要表避免昂貴查詢
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);
  const cached = await cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const startTime = Date.now();

      try {
        const summaryRows = await fetchSummaryRows(viewerId);

        if (summaryRows.length > 0) {
          // 請求路徑不再同步打 Helix 校正直播狀態並改寫全體觀眾 summary 列
          // （會觸發大範圍寫入與快取近乎每分鐘被清）。直播狀態以 channels 表為準：
          // update-live-status job 每分鐘維護，fetchSummaryRows 直播欄位只讀 channels 表，
          // 新鮮度上限為 job 週期 + 本快取 TTL，與先前（快取命中時同樣不校正）一致。
          const mapped = mapSummaryRowsToFollowedChannels(summaryRows);

          // 背景同步 summary 表的 messageCount/totalWatchMin，避免 LEFT JOIN 失效時顯示舊值
          void scheduleSummaryStatsSync(viewerId);

          const totalTime = Date.now() - startTime;
          logger.debug(
            "ViewerService",
            `getFollowedChannels 已由摘要表回應，耗時 ${totalTime}ms（共 ${mapped.length} 個頻道）`
          );
          return mapped;
        }

        const snapshotAt = new Date();
        const computed = await buildFollowedChannelsFromSource(viewerId);
        // persistSummaryRows 改為往外丟錯，降級路徑在此吞掉，
        // 寫入失敗仍回傳即時計算結果（錯誤已在 persistSummaryRows 記 warn）。
        await persistSummaryRows(viewerId, computed, snapshotAt).catch((): void => undefined);

        const totalTime = Date.now() - startTime;
        logger.debug(
          "ViewerService",
          `getFollowedChannels 已重建摘要，耗時 ${totalTime}ms（共 ${computed.length} 個頻道）`
        );
        return computed;
      } catch (error) {
        logger.error("ViewerService", "取得追蹤頻道列表失敗", error);
        throw error;
      }
    },
    ttl, // 適應性 TTL（根據記憶體壓力從 30 秒到 3 分鐘）
    [`viewer:${viewerId}`, CacheTags.VIEWER_CHANNELS],
    { schema: z.array(followedChannelSchema) }
  );

  const overlaid = await applyLiveSnapshot(cached);
  const sortedAll = sortFollowedChannels(overlaid);
  // liveOnly 在排序後過濾：直播頻道本就排最前，過濾結果維持
  // 既有排序；上限套在過濾後，直播數達上限才截斷。
  const sorted = options?.liveOnly ? sortedAll.filter((channel) => channel.isLive) : sortedAll;
  if (sorted.length > MAX_FOLLOWED_CHANNELS_RETURNED) {
    logger.warn(
      "ViewerService",
      `追蹤清單超過回傳上限，截斷 ${sorted.length} -> ${MAX_FOLLOWED_CHANNELS_RETURNED}（viewer=${hashLogId(viewerId)}）`
    );
    return sorted.slice(0, MAX_FOLLOWED_CHANNELS_RETURNED);
  }
  return sorted;
}

function compareFollowedThenName(a: FollowedChannel, b: FollowedChannel): number {
  const aFollowed = a.followedAt ? new Date(a.followedAt).getTime() : 0;
  const bFollowed = b.followedAt ? new Date(b.followedAt).getTime() : 0;
  if (aFollowed !== bFollowed) {
    return bFollowed - aFollowed;
  }
  const displayCompare = a.displayName.localeCompare(b.displayName, "zh-Hant");
  if (displayCompare !== 0) {
    return displayCompare;
  }
  return a.id.localeCompare(b.id);
}

function compareLiveChannels(a: FollowedChannel, b: FollowedChannel): number {
  const aStarted = a.streamStartedAt ? new Date(a.streamStartedAt).getTime() : 0;
  const bStarted = b.streamStartedAt ? new Date(b.streamStartedAt).getTime() : 0;
  if (aStarted !== bStarted) {
    return bStarted - aStarted;
  }
  return compareFollowedThenName(a, b);
}

function compareOfflineChannels(a: FollowedChannel, b: FollowedChannel): number {
  const aLast = a.lastWatched ? new Date(a.lastWatched).getTime() : null;
  const bLast = b.lastWatched ? new Date(b.lastWatched).getTime() : null;

  // 兩邊都有 lastWatched 直接回差值：相等回 0 維持輸入順序，
  // 不可落到 followedAt 比較（辯論確認的既有語意）
  if (aLast !== null && bLast !== null) return bLast - aLast;
  if (aLast !== null && bLast === null) return -1;
  if (aLast === null && bLast !== null) return 1;

  return compareFollowedThenName(a, b);
}

function sortFollowedChannels(channels: FollowedChannel[]): FollowedChannel[] {
  return [...channels].sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;

    const messageDiff = (b.messageCount || 0) - (a.messageCount || 0);
    if (messageDiff !== 0) {
      return messageDiff;
    }

    return a.isLive && b.isLive ? compareLiveChannels(a, b) : compareOfflineChannels(a, b);
  });
}

function mapSummaryRowsToFollowedChannels(rows: ViewerChannelSummaryRow[]): FollowedChannel[] {
  return rows.map((row) => ({
    id: row.channelId,
    channelName: row.channelName,
    displayName: row.displayName,
    avatarUrl:
      row.avatarUrl ||
      `https://ui-avatars.com/api/?name=${encodeURIComponent(row.displayName)}&background=6366f1&color=fff&size=150`,
    category: row.category || "Uncategorized",
    isLive: Boolean(row.isLive),
    viewerCount: row.viewerCount,
    streamStartedAt:
      row.streamStartedAt instanceof Date
        ? row.streamStartedAt.toISOString()
        : row.streamStartedAt || null,
    followedAt:
      row.followedAt instanceof Date ? row.followedAt.toISOString() : row.followedAt || null,
    tags: ["中文", "遊戲"],
    lastWatched:
      row.lastWatched instanceof Date ? row.lastWatched.toISOString() : row.lastWatched || null,
    totalWatchMinutes: row.totalWatchMin,
    messageCount: row.messageCount,
    isExternal: Boolean(row.isExternal),
  }));
}

export async function warmViewerChannelsCache(limit = 100): Promise<void> {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const active = await prisma.viewerChannelLifetimeStats.findMany({
    where: {
      lastWatchedAt: {
        gte: oneDayAgo,
      },
    },
    select: {
      viewerId: true,
    },
    distinct: ["viewerId"],
    take: limit,
  });

  const viewerIds = active.map((row) => row.viewerId);
  if (viewerIds.length === 0) {
    return;
  }

  const CONCURRENCY = 8;
  for (let i = 0; i < viewerIds.length; i += CONCURRENCY) {
    const batch = viewerIds.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((viewerId) => getFollowedChannels(viewerId))
    );

    results.forEach((result, index) => {
      if (result.status === "rejected") {
        // batch[index] 是 viewerId 明文，變數名不在 lint 名單內所以沒被擋
        logger.warn(
          "ViewerService",
          `預熱觀眾快取失敗：viewer=${hashLogId(batch[index])}`,
          result.reason
        );
      }
    });
  }
}
