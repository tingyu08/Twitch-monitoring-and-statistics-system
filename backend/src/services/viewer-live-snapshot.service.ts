import { z } from "zod";

import { CacheTags } from "../constants";
import { prisma } from "../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../utils/cache-manager";
import { logger } from "../utils/logger";

/**
 * 直播欄位自每人追蹤清單快取
 * 拆出，改疊加全站共用「直播中頻道」快照。
 *
 * 原本任一頻道開/關台或換遊戲就清 VIEWER_CHANNELS tag，所有觀眾
 * 清單快取一起失效、下一輪輪詢集體回源。精準清 viewer:{id} 又會
 * 連帶清 daily_watch 全歷史加總與 auth snapshot，且
 * 逐觀眾失效的 Redis 指令數比全站清更高。快照只有一份：開關台/
 * 換遊戲只清 LIVE_CHANNELS_SNAPSHOT tag，清單本體（靜態/統計欄位）
 * 不受影響，直播狀態新鮮度不低於現行（失效即重查、TTL 兜底）。
 *
 * 疊加語意：不在快照的頻道視為離線（viewerCount 0、streamStartedAt
 * null）；離線頻道的 category 沿用清單快取值（最舊到清單 TTL）；
 * isExternal 頻道不在快照時保留清單原值（其直播狀態不由 channels
 * 表維護）；快照查詢失敗時沿用清單快取的直播欄位，不讓清單請求
 * 跟著失敗。
 */
export const liveChannelSnapshotEntrySchema = z.object({
  channelId: z.string(),
  viewerCount: z.number().nullable(),
  streamStartedAt: z.string().nullable(),
  category: z.string().nullable(),
});
export type LiveChannelSnapshotEntry = z.infer<typeof liveChannelSnapshotEntrySchema>;

const LIVE_SNAPSHOT_CACHE_KEY = "channels:live_snapshot";

export async function getLiveChannelsSnapshot(): Promise<LiveChannelSnapshotEntry[]> {
  const ttl = getAdaptiveTTL(CacheTTL.SHORT, cacheManager);
  return cacheManager.getOrSetWithTags(
    LIVE_SNAPSHOT_CACHE_KEY,
    async () => {
      const rows = await prisma.channel.findMany({
        where: { isLive: true },
        select: {
          id: true,
          currentViewerCount: true,
          currentStreamStartedAt: true,
          currentGameName: true,
        },
      });
      return rows.map((row) => ({
        channelId: row.id,
        viewerCount: row.currentViewerCount,
        streamStartedAt: row.currentStreamStartedAt
          ? row.currentStreamStartedAt.toISOString()
          : null,
        category: row.currentGameName,
      }));
    },
    ttl,
    [CacheTags.LIVE_CHANNELS_SNAPSHOT],
    { schema: z.array(liveChannelSnapshotEntrySchema) }
  );
}

/** 開關台/換遊戲後呼叫：只清共用快照，不動任何觀眾清單快取。 */
export async function invalidateLiveChannelsSnapshot(): Promise<void> {
  await cacheManager.invalidateTag(CacheTags.LIVE_CHANNELS_SNAPSHOT);
}

/** 疊加所需的最小結構（services 不 import modules 型別） */
export interface LiveOverlayChannel {
  id: string;
  category: string;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: string | null;
  isExternal: boolean;
}

export function overlayLiveSnapshot<T extends LiveOverlayChannel>(
  channels: T[],
  snapshot: LiveChannelSnapshotEntry[]
): T[] {
  const liveByChannelId = new Map(snapshot.map((entry) => [entry.channelId, entry]));
  return channels.map((channel) => {
    const live = liveByChannelId.get(channel.id);
    if (live) {
      return {
        ...channel,
        isLive: true,
        viewerCount: live.viewerCount,
        streamStartedAt: live.streamStartedAt,
        category: live.category || channel.category,
      };
    }
    if (channel.isExternal) {
      return channel;
    }
    if (!channel.isLive && channel.viewerCount === 0 && channel.streamStartedAt === null) {
      return channel;
    }
    return { ...channel, isLive: false, viewerCount: 0, streamStartedAt: null };
  });
}

/**
 * 取得快照並疊加；快照查詢失敗只 warn 並回傳清單原值（直播欄位
 * 陳舊到清單 TTL，不比拆分前差），不讓清單請求失敗。
 */
export async function applyLiveSnapshot<T extends LiveOverlayChannel>(channels: T[]): Promise<T[]> {
  try {
    const snapshot = await getLiveChannelsSnapshot();
    return overlayLiveSnapshot(channels, snapshot);
  } catch (error) {
    logger.warn("ViewerService", "直播快照查詢失敗，沿用清單快取直播欄位", error);
    return channels;
  }
}
