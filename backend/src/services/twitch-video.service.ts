import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { twurpleAuthService } from "./twurple-auth.service";
import { logger } from "../utils/logger";
import { hashLogId } from "../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import { retryDatabaseOperation } from "../utils/db-retry";
import { importTwurpleApi } from "../utils/dynamic-import";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { WriteGuardKeys } from "../constants";
import { lockFollowOwnerEligible } from "../utils/viewer-eligibility";
import { withTimeout } from "../utils/timeout.utils";

// 明確標 Helix 回應形狀，withTimeout 泛型才推得出型別
interface HelixPageResponse {
  data?: unknown;
  pagination?: { cursor?: string };
}
interface ViewerVideosResponse {
  data: Array<{
    id: string;
    title: string;
    url: string;
    thumbnailUrl: string;
    views: number;
    duration: string;
    publishDate: Date;
  }>;
}
interface ViewerClipsResponse {
  data: Array<{
    id: string;
    creatorDisplayName: string | null;
    title: string;
    url: string;
    thumbnailUrl: string;
    views: number;
    duration: number;
    creationDate: Date;
  }>;
}

// ApiClient 透過動態導入拿不到型別，
// 明確標出本服務實際用到的三個入口，不再回 any。
interface VideoApiClient {
  callApi(options: {
    type: string;
    url: string;
    query: Record<string, string>;
  }): Promise<HelixPageResponse>;
  videos: {
    getVideosByUser(
      userId: string,
      options: { limit: number; type: string }
    ): Promise<ViewerVideosResponse>;
  };
  clips: {
    getClipsForBroadcaster(
      broadcasterId: string,
      options: { limit: number }
    ): Promise<ViewerClipsResponse>;
  };
}

export class TwurpleVideoService {
  private apiClient: VideoApiClient | null = null;

  private async getClient(): Promise<VideoApiClient> {
    if (!this.apiClient) {
      const { ApiClient } = await importTwurpleApi();
      const authProvider = await twurpleAuthService.getAppAuthProvider();
      this.apiClient = new ApiClient({ authProvider }) as unknown as VideoApiClient;
    }
    return this.apiClient;
  }

  private async batchUpsertVideos(
    streamerId: string,
    videos: Array<{
      id: string;
      title: string;
      description: string | null;
      url: string;
      thumbnailUrl: string | null;
      viewCount: number;
      duration: string;
      language: string | null;
      type: string;
      createdAt: Date;
      publishedAt: Date;
    }>
  ): Promise<void> {
    if (videos.length === 0) return;

    const rows = Prisma.join(
      videos.map(
        (video) =>
          Prisma.sql`(
          ${randomUUID()},
          ${video.id},
          ${streamerId},
          ${video.title},
          ${video.description},
          ${video.url},
          ${video.thumbnailUrl},
          ${video.viewCount},
          ${video.duration},
          ${video.language},
          ${video.type},
          ${video.createdAt.toISOString()},
          ${video.publishedAt.toISOString()}
        )`
      )
    );

    // 直播中 VOD（archive）首次同步時 duration 只到當下，舊的
    // ON CONFLICT 不更新 duration，關台後長度永遠停在同步那刻。比照
    // viewer_channel_videos 一併更新 duration / url / publishedAt（後兩者
    // highlight/upload 發布後可能變動），保持兩張 VOD 表一致。
    await runWithWriteGuard(WriteGuardKeys.SYNC_VIDEOS_UPSERT, () =>
      retryDatabaseOperation(() =>
        prisma.$transaction(async (tx) => {
          // 資格鎖防刪帳後寫回 videos
          if (!(await lockFollowOwnerEligible(tx, streamerId, "streamer"))) return;
          await tx.$executeRaw(Prisma.sql`
      INSERT INTO videos (
        id,
        "twitchVideoId",
        "streamerId",
        title,
        description,
        url,
        "thumbnailUrl",
        "viewCount",
        duration,
        language,
        type,
        "createdAt",
        "publishedAt"
      )
      VALUES ${rows}
      ON CONFLICT("twitchVideoId") DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        "thumbnailUrl" = excluded."thumbnailUrl",
        "viewCount" = excluded."viewCount",
        duration = excluded.duration,
        url = excluded.url,
        "publishedAt" = excluded."publishedAt",
        "scrapedAt" = NOW()
    `);
        })
      )
    );
  }

  private async batchUpsertClips(
    streamerId: string,
    clips: Array<{
      id: string;
      creatorId: string | null;
      creatorName: string | null;
      videoId: string | null;
      gameId: string | null;
      title: string;
      url: string;
      embedUrl: string | null;
      thumbnailUrl: string | null;
      viewCount: number;
      duration: number;
      createdAt: Date;
    }>
  ): Promise<void> {
    if (clips.length === 0) return;

    const rows = Prisma.join(
      clips.map(
        (clip) =>
          Prisma.sql`(
          ${randomUUID()},
          ${clip.id},
          ${streamerId},
          ${clip.creatorId},
          ${clip.creatorName},
          ${clip.videoId},
          ${clip.gameId},
          ${clip.title},
          ${clip.url},
          ${clip.embedUrl},
          ${clip.thumbnailUrl},
          ${clip.viewCount},
          ${clip.duration},
          ${clip.createdAt.toISOString()}
        )`
      )
    );

    await runWithWriteGuard(WriteGuardKeys.SYNC_CLIPS_UPSERT, () =>
      retryDatabaseOperation(() =>
        prisma.$transaction(async (tx) => {
          if (!(await lockFollowOwnerEligible(tx, streamerId, "streamer"))) return;
          await tx.$executeRaw(Prisma.sql`
      INSERT INTO clips (
        id,
        "twitchClipId",
        "streamerId",
        "creatorId",
        "creatorName",
        "videoId",
        "gameId",
        title,
        url,
        "embedUrl",
        "thumbnailUrl",
        "viewCount",
        duration,
        "createdAt"
      )
      VALUES ${rows}
      ON CONFLICT("twitchClipId") DO UPDATE SET
        title = excluded.title,
        "viewCount" = excluded."viewCount",
        "thumbnailUrl" = excluded."thumbnailUrl",
        "scrapedAt" = NOW()
    `);
        })
      )
    );
  }

  private async batchUpsertViewerVideos(
    channelId: string,
    videos: Array<{
      twitchVideoId: string;
      title: string;
      url: string;
      thumbnailUrl: string;
      viewCount: number;
      duration: string;
      publishedAt: Date;
    }>
  ): Promise<void> {
    if (videos.length === 0) return;

    const syncedAt = new Date();
    const rows = Prisma.join(
      videos.map(
        (video) =>
          Prisma.sql`(
          ${randomUUID()},
          ${video.twitchVideoId},
          ${channelId},
          ${video.title},
          ${video.url},
          ${video.thumbnailUrl},
          ${video.viewCount},
          ${video.duration},
          ${video.publishedAt.toISOString()},
          ${syncedAt.toISOString()}
        )`
      )
    );

    await retryDatabaseOperation(() =>
      prisma.$executeRaw(Prisma.sql`
        INSERT INTO viewer_channel_videos (
          id,
          "twitchVideoId",
          "channelId",
          title,
          url,
          "thumbnailUrl",
          "viewCount",
          duration,
          "publishedAt",
          "syncedAt"
        )
        VALUES ${rows}
        ON CONFLICT("twitchVideoId") DO UPDATE SET
          "channelId" = excluded."channelId",
          title = excluded.title,
          url = excluded.url,
          "thumbnailUrl" = excluded."thumbnailUrl",
          "viewCount" = excluded."viewCount",
          duration = excluded.duration,
          "publishedAt" = excluded."publishedAt",
          "syncedAt" = excluded."syncedAt"
      `)
    );
  }

  private async batchUpsertViewerClips(
    channelId: string,
    clips: Array<{
      twitchClipId: string;
      creatorName: string | null;
      title: string;
      url: string;
      thumbnailUrl: string;
      viewCount: number;
      duration: number;
      createdAt: Date;
    }>
  ): Promise<void> {
    if (clips.length === 0) return;

    const syncedAt = new Date();
    const rows = Prisma.join(
      clips.map(
        (clip) =>
          Prisma.sql`(
          ${randomUUID()},
          ${clip.twitchClipId},
          ${channelId},
          ${clip.creatorName},
          ${clip.title},
          ${clip.url},
          ${clip.thumbnailUrl},
          ${clip.viewCount},
          ${clip.duration},
          ${clip.createdAt.toISOString()},
          ${syncedAt.toISOString()}
        )`
      )
    );

    await retryDatabaseOperation(() =>
      prisma.$executeRaw(Prisma.sql`
        INSERT INTO viewer_channel_clips (
          id,
          "twitchClipId",
          "channelId",
          "creatorName",
          title,
          url,
          "thumbnailUrl",
          "viewCount",
          duration,
          "createdAt",
          "syncedAt"
        )
        VALUES ${rows}
        ON CONFLICT("twitchClipId") DO UPDATE SET
          "channelId" = excluded."channelId",
          "creatorName" = excluded."creatorName",
          title = excluded.title,
          url = excluded.url,
          "thumbnailUrl" = excluded."thumbnailUrl",
          "viewCount" = excluded."viewCount",
          duration = excluded.duration,
          "createdAt" = excluded."createdAt",
          "syncedAt" = excluded."syncedAt"
      `)
    );
  }

  /**
   * 同步實況主的 VOD (Videos)
   * 預設同步所有可取得的封存影片 (Archive)
   */
  async syncVideos(userId: string, streamerId: string) {
    try {
      const client = await this.getClient();
      const MAX_PAGES = 20;
      const PAGE_SIZE = 100;
      let cursor: string | undefined;
      let page = 0;
      let syncedCount = 0;
      let fetchedPages = 0;
      // 完整抓取（未被 MAX_PAGES 截斷）時做差異刪除，
      // 清掉已在 Twitch 刪除的 VOD
      const fetchedIds: string[] = [];
      let completedFetch = false;

      const normalizeThumbnail = (url?: string | null) => {
        if (!url) return null;
        return url
          .replace("%{width}", "320")
          .replace("%{height}", "180")
          .replace("{width}", "320")
          .replace("{height}", "180");
      };

      while (page < MAX_PAGES) {
        fetchedPages++;
        // Twurple 無請求逾時，Helix 不回應會卡住
        // sync-videos 整輪循序迴圈（undici 預設約 300 秒），job 旗標打不斷
        // await；逾時走既有 catch 往外丟，差異刪除因未 completedFetch 不執行
        const response = await withTimeout<HelixPageResponse>(
          client.callApi({
            type: "helix",
            url: "videos",
            query: {
              user_id: userId,
              type: "archive",
              first: String(PAGE_SIZE),
              ...(cursor ? { after: cursor } : {}),
            },
          }),
          15000,
          "Helix videos timed out"
        );

        const data = (response?.data || []) as Array<{
          id: string;
          title: string;
          description: string | null;
          url: string;
          thumbnail_url: string | null;
          view_count: number;
          duration: string;
          language: string | null;
          type: string;
          created_at: string;
          published_at: string;
        }>;

        if (data.length === 0) {
          completedFetch = true;
          break;
        }
        fetchedIds.push(...data.map((v) => v.id));

        await this.batchUpsertVideos(
          streamerId,
          data.map((video) => ({
            id: video.id,
            title: video.title,
            description: video.description,
            url: video.url,
            thumbnailUrl: normalizeThumbnail(video.thumbnail_url),
            viewCount: video.view_count,
            duration: video.duration,
            language: video.language,
            type: video.type,
            createdAt: new Date(video.created_at),
            publishedAt: new Date(video.published_at),
          }))
        );

        syncedCount += data.length;

        cursor = response?.pagination?.cursor;
        if (!cursor) {
          completedFetch = true;
          break;
        }
        page++;
      }

      // 差異刪除。syncedCount=0 時不刪（避免 API 異常回空清單誤刪全庫）
      // 比照 clips 加 7 天寬限（scrapedAt 於 upsert 時
      // 更新為 NOW）。分頁期間 Twitch 上有 VOD 被刪會讓 cursor 位移
      // 跳過一支，無寬限會把還存在的 VOD 誤刪到下一輪同步才回來。
      if (completedFetch && syncedCount > 0) {
        const graceCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const diffDelete = await runWithWriteGuard(
          WriteGuardKeys.SYNC_VIDEOS_CLEANUP,
          () =>
            retryDatabaseOperation(() =>
              prisma.video.deleteMany({
                where: {
                  streamerId,
                  type: "archive",
                  twitchVideoId: { notIn: fetchedIds },
                  scrapedAt: { lt: graceCutoff },
                },
              })
            ),
          { bulkDelete: true }
        );
        if (diffDelete.count > 0) {
          logger.debug(
            "TwitchVideo",
            `Removed ${diffDelete.count} videos deleted on Twitch for streamer ${hashLogId(streamerId)}`
          );
        }
      }

      // 清理超過 90 天的影片（實況主用表格）
      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

      const deleteResult = await runWithWriteGuard(
        WriteGuardKeys.SYNC_VIDEOS_CLEANUP,
        () =>
          retryDatabaseOperation(() =>
            prisma.video.deleteMany({
              where: {
                streamerId: streamerId,
                publishedAt: { lt: ninetyDaysAgo },
              },
            })
          ),
        { bulkDelete: true }
      );

      if (deleteResult.count > 0) {
        logger.debug(
          "TwitchVideo",
          `Cleaned up ${deleteResult.count} videos older than 90 days for streamer ${hashLogId(streamerId)}`
        );
      }

      if (syncedCount === 0) {
        logger.warn(
          "TwitchVideo",
          `Sync completed with zero videos (streamerId=${hashLogId(streamerId)}, fetchedPages=${fetchedPages})`
        );
      } else {
        logger.info(
          "TwitchVideo",
          `Synced ${syncedCount} videos (streamerId=${hashLogId(streamerId)}, fetchedPages=${fetchedPages})`
        );
      }
    } catch (error) {
      // 不記 Twitch userId；streamerId 亦以 hashLogId 關聯
      logger.error(
        "TwitchVideo",
        `Failed to sync videos (streamerId=${hashLogId(streamerId)})`,
        error
      );
      // 往外丟讓 job 統計失敗，不再假成功（頁面呼叫端自行 catch）
      throw error;
    }
  }

  /**
   * 同步觀眾追蹤名單用的影片（ViewerChannelVideo）
   * 每個 Channel 最多保留 6 部最新影片
   *
   * @param channelId - 資料庫中的 Channel ID
   * @param twitchUserId - Twitch 用戶 ID
   */
  async syncViewerVideos(channelId: string, twitchUserId: string) {
    try {
      const client = await this.getClient();

      // 獲取最新 6 筆 Archive (過往實況)
      // 同上，viewer videos Helix 呼叫包逾時（逾時走既有 catch）
      const videos = await withTimeout<ViewerVideosResponse>(
        client.videos.getVideosByUser(twitchUserId, {
          limit: 6,
          type: "archive",
        }),
        15000,
        "Helix getVideosByUser timed out"
      );

      const incomingVideos = videos.data.map(
        (video: {
          id: string;
          title: string;
          url: string;
          thumbnailUrl: string;
          views: number;
          duration: string;
          publishDate: Date;
        }) => ({
          twitchVideoId: video.id,
          title: video.title,
          url: video.url,
          thumbnailUrl: video.thumbnailUrl
            .replace("%{width}", "320")
            .replace("%{height}", "180")
            .replace("{width}", "320")
            .replace("{height}", "180"),
          viewCount: video.views,
          duration: video.duration,
          publishedAt: video.publishDate,
        })
      );

      // 優化：差異化更新，避免每次全刪全建
      // 使用循序操作取代 interactive transaction，避免多次 round-trip
      // 累積超過 transaction timeout 造成 P2028 錯誤
      await runWithWriteGuard(WriteGuardKeys.SYNC_VIEWER_VIDEOS, async () => {
        const existing = await retryDatabaseOperation(() =>
          prisma.viewerChannelVideo.findMany({
            where: { channelId },
            select: {
              id: true,
              twitchVideoId: true,
              title: true,
              url: true,
              thumbnailUrl: true,
              viewCount: true,
              duration: true,
              publishedAt: true,
            },
          })
        );

        const incomingIds = incomingVideos.map(
          (video: { twitchVideoId: string }) => video.twitchVideoId
        );

        await retryDatabaseOperation(() =>
          prisma.viewerChannelVideo.deleteMany({
            where: {
              channelId,
              ...(incomingIds.length > 0 ? { twitchVideoId: { notIn: incomingIds } } : {}),
            },
          })
        );

        if (incomingIds.length === 0) return;

        const existingByTwitchId = new Map(existing.map((row) => [row.twitchVideoId, row]));

        const videosToUpsert: typeof incomingVideos = [];

        for (const incoming of incomingVideos) {
          const prev = existingByTwitchId.get(incoming.twitchVideoId);

          if (!prev) {
            videosToUpsert.push(incoming);
            continue;
          }

          const changed =
            prev.title !== incoming.title ||
            prev.url !== incoming.url ||
            (prev.thumbnailUrl || "") !== incoming.thumbnailUrl ||
            prev.viewCount !== incoming.viewCount ||
            prev.duration !== incoming.duration ||
            prev.publishedAt.getTime() !== incoming.publishedAt.getTime();

          if (changed) {
            videosToUpsert.push(incoming);
          }
        }

        await this.batchUpsertViewerVideos(channelId, videosToUpsert);
      });

      logger.debug(
        "TwitchVideo",
        `Synced ${videos.data.length} viewer videos for channel ${channelId}`
      );
    } catch (error) {
      logger.error("TwitchVideo", `Failed to sync viewer videos for channel ${channelId}`, error);
      // VU（ERR-2）：往外丟讓 job 統計失敗，不再假成功（同 syncVideos）
      throw error;
    }
  }

  /**
   * 同步實況主的 Clips (精華)
   * 透過分頁同步所有可取得的剪輯
   */
  async syncClips(userId: string, streamerId: string) {
    try {
      const client = await this.getClient();
      const MAX_PAGES = 50;
      const PAGE_SIZE = 100;
      let cursor: string | undefined;
      let page = 0;
      let syncedCount = 0;
      let fetchedPages = 0;
      // 完整抓取時差異刪除已在 Twitch 刪除的剪輯
      const fetchedIds: string[] = [];
      let completedFetch = false;

      const normalizeThumbnail = (url?: string | null) => {
        if (!url) return null;
        return url
          .replace("%{width}", "320")
          .replace("%{height}", "180")
          .replace("{width}", "320")
          .replace("{height}", "180");
      };

      while (page < MAX_PAGES) {
        fetchedPages++;
        // 同 videos，clips 分頁 Helix 呼叫包逾時
        const response = await withTimeout<HelixPageResponse>(
          client.callApi({
            type: "helix",
            url: "clips",
            query: {
              broadcaster_id: userId,
              first: String(PAGE_SIZE),
              ...(cursor ? { after: cursor } : {}),
            },
          }),
          15000,
          "Helix clips timed out"
        );

        const data = (response?.data || []) as Array<{
          id: string;
          url: string;
          embed_url: string | null;
          creator_id: string | null;
          creator_name: string | null;
          video_id: string | null;
          game_id: string | null;
          title: string;
          view_count: number;
          created_at: string;
          thumbnail_url: string | null;
          duration: number;
        }>;

        if (data.length === 0) {
          completedFetch = true;
          break;
        }
        fetchedIds.push(...data.map((c) => c.id));

        await this.batchUpsertClips(
          streamerId,
          data.map((clip) => ({
            id: clip.id,
            creatorId: clip.creator_id,
            creatorName: clip.creator_name,
            videoId: clip.video_id,
            gameId: clip.game_id,
            title: clip.title,
            url: clip.url,
            embedUrl: clip.embed_url,
            thumbnailUrl: normalizeThumbnail(clip.thumbnail_url),
            viewCount: clip.view_count,
            duration: clip.duration,
            createdAt: new Date(clip.created_at),
          }))
        );

        syncedCount += data.length;

        cursor = response?.pagination?.cursor;
        if (!cursor) {
          completedFetch = true;
          break;
        }
        page++;
      }

      // 差異刪除。syncedCount=0 不刪；fetchedIds 達約 1000
      // 視為可能被 API 結果上限截斷不刪；只刪 scrapedAt 超過 7 天
      // 未再出現的列，避免分頁期間排名變動跳過的剪輯被誤刪。
      if (completedFetch && syncedCount > 0 && fetchedIds.length < 1000) {
        const graceCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const diffDelete = await runWithWriteGuard(
          WriteGuardKeys.SYNC_CLIPS_UPSERT,
          () =>
            retryDatabaseOperation(() =>
              prisma.clip.deleteMany({
                where: {
                  streamerId,
                  twitchClipId: { notIn: fetchedIds },
                  scrapedAt: { lt: graceCutoff },
                },
              })
            ),
          { bulkDelete: true }
        );
        if (diffDelete.count > 0) {
          logger.debug(
            "TwitchVideo",
            `Removed ${diffDelete.count} clips deleted on Twitch for streamer ${hashLogId(streamerId)}`
          );
        }
      }

      if (syncedCount === 0) {
        logger.warn(
          "TwitchVideo",
          `Sync completed with zero clips (streamerId=${hashLogId(streamerId)}, fetchedPages=${fetchedPages})`
        );
      } else {
        logger.info(
          "TwitchVideo",
          `Synced ${syncedCount} clips (streamerId=${hashLogId(streamerId)}, fetchedPages=${fetchedPages})`
        );
      }
    } catch (error) {
      // 不記 Twitch userId；streamerId 亦以 hashLogId 關聯
      logger.error(
        "TwitchVideo",
        `Failed to sync clips (streamerId=${hashLogId(streamerId)})`,
        error
      );
      throw error;
    }
  }

  /**
   * 同步觀眾追蹤名單用的剪輯（ViewerChannelClip）
   * 只保留觀看次數最高的 6 部剪輯
   *
   * 策略：
   * - 從 Twitch API 抓取 Top 6 熱門剪輯
   * - 與現有資料比較，只更新有變化的部分
   * - 刪除不在 Top 6 的舊資料
   *
   * @param channelId - 資料庫中的 Channel ID
   * @param twitchUserId - Twitch 用戶 ID
   */
  async syncViewerClips(channelId: string, twitchUserId: string) {
    try {
      const client = await this.getClient();

      // 獲取觀看次數最高的 6 部剪輯（Twitch API 預設按熱門排序）
      // 同上，viewer clips Helix 呼叫包逾時（逾時走既有 catch）
      const topClips = await withTimeout<ViewerClipsResponse>(
        client.clips.getClipsForBroadcaster(twitchUserId, {
          limit: 6,
        }),
        15000,
        "Helix getClipsForBroadcaster timed out"
      );

      const incomingClips = topClips.data.map(
        (clip: {
          id: string;
          creatorDisplayName: string | null;
          title: string;
          url: string;
          thumbnailUrl: string;
          views: number;
          duration: number;
          creationDate: Date;
        }) => ({
          twitchClipId: clip.id,
          // ViewerChannelClip 無 creatorId，刪帳清不掉剪輯者名稱且同步會寫回；
          // 前端觀眾頁未顯示此欄位，固定寫 null（既有列下次同步因 changed 清除）
          creatorName: null as string | null,
          title: clip.title,
          url: clip.url,
          thumbnailUrl: clip.thumbnailUrl
            .replace("%{width}", "320")
            .replace("%{height}", "180")
            .replace("{width}", "320")
            .replace("{height}", "180"),
          viewCount: clip.views,
          duration: clip.duration,
          createdAt: clip.creationDate,
        })
      );

      // 優化：差異化更新，避免每次全刪全建
      // 使用循序操作取代 interactive transaction，避免多次 round-trip
      // 累積超過 transaction timeout 造成 P2028 錯誤
      await runWithWriteGuard(WriteGuardKeys.SYNC_VIEWER_CLIPS, async () => {
        const existing = await retryDatabaseOperation(() =>
          prisma.viewerChannelClip.findMany({
            where: { channelId },
            select: {
              id: true,
              twitchClipId: true,
              creatorName: true,
              title: true,
              url: true,
              thumbnailUrl: true,
              viewCount: true,
              duration: true,
              createdAt: true,
            },
          })
        );

        const incomingIds = incomingClips.map(
          (clip: { twitchClipId: string }) => clip.twitchClipId
        );

        await retryDatabaseOperation(() =>
          prisma.viewerChannelClip.deleteMany({
            where: {
              channelId,
              ...(incomingIds.length > 0 ? { twitchClipId: { notIn: incomingIds } } : {}),
            },
          })
        );

        if (incomingIds.length === 0) return;

        const existingByTwitchId = new Map(existing.map((row) => [row.twitchClipId, row]));

        const clipsToUpsert: typeof incomingClips = [];

        for (const incoming of incomingClips) {
          const prev = existingByTwitchId.get(incoming.twitchClipId);

          if (!prev) {
            clipsToUpsert.push(incoming);
            continue;
          }

          const changed =
            (prev.creatorName || "") !== (incoming.creatorName || "") ||
            prev.title !== incoming.title ||
            prev.url !== incoming.url ||
            (prev.thumbnailUrl || "") !== incoming.thumbnailUrl ||
            prev.viewCount !== incoming.viewCount ||
            prev.duration !== incoming.duration ||
            prev.createdAt.getTime() !== incoming.createdAt.getTime();

          if (changed) {
            clipsToUpsert.push(incoming);
          }
        }

        await this.batchUpsertViewerClips(channelId, clipsToUpsert);
      });

      logger.debug(
        "TwitchVideo",
        `Synced ${topClips.data.length} viewer clips for channel ${channelId}`
      );
    } catch (error) {
      logger.error("TwitchVideo", `Failed to sync viewer clips for channel ${channelId}`, error);
      // VU（ERR-2）：往外丟讓 job 統計失敗，不再假成功（同 syncClips）
      throw error;
    }
  }
}

export const twurpleVideoService = new TwurpleVideoService();
