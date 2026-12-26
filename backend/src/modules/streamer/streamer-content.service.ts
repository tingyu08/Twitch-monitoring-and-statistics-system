// ADZ（rescore-2 #1）：影片/剪輯清單與首頁空清單同步，自 streamer.service.ts 拆出。
import { prisma } from "../../db/prisma";
import { twurpleVideoService } from "../../services/twitch-video.service";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";

// 首頁空清單時請求內同步呼叫 Twitch。原本節流 key 要等 sync 完才寫，
// 同一實況主的並行首頁請求（多分頁、重整、前後台同時開）會各自打一輪 Twitch 分頁 API。
// 改為：sync 開始前就寫節流 key（失敗也不會每個請求重打），且依 kind+streamerId 合併
// in-flight sync——並行請求共用同一個 promise，結束後各自重查 DB。
const CONTENT_SYNC_THROTTLE_SECONDS = 120;
const inFlightContentSyncs = new Map<string, Promise<boolean>>();

/** 回傳 true 表示有實際跑過（或等到）一次 sync，呼叫端應重查 DB。 */
async function syncContentOnFirstEmptyPage(
  kind: "videos" | "clips",
  streamerId: string,
  sync: (twitchUserId: string, streamerId: string) => Promise<unknown>
): Promise<boolean> {
  const inFlightKey = `${kind}:${streamerId}`;
  const existing = inFlightContentSyncs.get(inFlightKey);
  if (existing) {
    return existing;
  }

  const syncThrottleKey = `streamer:${streamerId}:${kind}:sync-attempted`;
  if (cacheManager.get<boolean>(syncThrottleKey)) {
    return false;
  }
  cacheManager.set(syncThrottleKey, true, CONTENT_SYNC_THROTTLE_SECONDS);

  const promise = (async (): Promise<boolean> => {
    const streamer = await prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { twitchUserId: true },
    });
    if (!streamer?.twitchUserId) {
      return false;
    }
    try {
      await sync(streamer.twitchUserId, streamerId);
    } catch (error) {
      // sync 失敗維持頁面 200 空清單（節流 key 已寫，不會連打）
      logger.warn("StreamerService", `Content sync failed (${kind})`, error);
      return false;
    }
    return true;
  })().finally(() => {
    inFlightContentSyncs.delete(inFlightKey);
  });
  inFlightContentSyncs.set(inFlightKey, promise);
  return promise;
}

export async function getStreamerVideos(streamerId: string, limit = 20, page = 1) {
  const skip = (page - 1) * limit;
  const fetchVideos = () =>
    Promise.all([
      prisma.video.findMany({
        where: { streamerId },
        // 唯一次排序鍵，避免 offset 分頁同值重複/漏項
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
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
        take: limit,
        skip,
      }),
      prisma.video.count({ where: { streamerId } }),
    ]);

  let [data, total] = await fetchVideos();

  // 合併並行 sync、sync 前先寫節流 key（見 syncContentOnFirstEmptyPage）
  if (page === 1 && total === 0) {
    const synced = await syncContentOnFirstEmptyPage("videos", streamerId, (twitchUserId, id) =>
      twurpleVideoService.syncVideos(twitchUserId, id)
    );
    if (synced) {
      [data, total] = await fetchVideos();
    }
  }

  return { data, total, page, totalPages: Math.ceil(total / limit) };
}

export async function getStreamerClips(streamerId: string, limit = 20, page = 1) {
  const skip = (page - 1) * limit;
  const fetchClips = () =>
    Promise.all([
      prisma.clip.findMany({
        where: { streamerId },
        // 唯一次排序鍵（同觀看數剪輯很多）
        orderBy: [{ viewCount: "desc" }, { id: "asc" }],
        select: {
          id: true,
          twitchClipId: true,
          creatorName: true,
          title: true,
          url: true,
          embedUrl: true,
          thumbnailUrl: true,
          viewCount: true,
          duration: true,
          createdAt: true,
        },
        take: limit,
        skip,
      }),
      prisma.clip.count({ where: { streamerId } }),
    ]);

  let [data, total] = await fetchClips();

  // 合併並行 sync、sync 前先寫節流 key（見 syncContentOnFirstEmptyPage）
  if (page === 1 && total === 0) {
    const synced = await syncContentOnFirstEmptyPage("clips", streamerId, (twitchUserId, id) =>
      twurpleVideoService.syncClips(twitchUserId, id)
    );
    if (synced) {
      [data, total] = await fetchClips();
    }
  }

  return { data, total, page, totalPages: Math.ceil(total / limit) };
}
