const mockCallApi = jest.fn();
const mockGetVideosByUser = jest.fn();
const mockGetClipsForBroadcaster = jest.fn();

const mockApiClient = {
  callApi: mockCallApi,
  videos: { getVideosByUser: mockGetVideosByUser },
  clips: { getClipsForBroadcaster: mockGetClipsForBroadcaster },
};

jest.mock("../../utils/image-host-warn", () => ({ warnUnknownImageHost: jest.fn() }));
jest.mock("../../db/prisma", () => ({
  prisma: {
    video: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    clip: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    viewerChannelVideo: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    viewerChannelClip: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([{ id: "streamer-1" }]),
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
      const { prisma } = jest.requireMock("../../db/prisma") as { prisma: unknown };
      return cb(prisma);
    }),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../../services/twurple-auth.service", () => ({
  twurpleAuthService: {
    getAppAuthProvider: jest.fn().mockResolvedValue({ provider: "mock" }),
  },
}));

jest.mock("../../utils/esm-import", () => ({
  importTwurpleApi: jest.fn().mockResolvedValue({
    ApiClient: jest.fn().mockImplementation(() => mockApiClient),
  }),
}));

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn) => fn()),
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {
    SYNC_VIDEOS_UPSERT: "sync-videos-upsert",
    SYNC_VIDEOS_CLEANUP: "sync-videos-cleanup",
    SYNC_CLIPS_UPSERT: "sync-clips-upsert",
    SYNC_VIEWER_VIDEOS: "sync-viewer-videos",
    SYNC_VIEWER_CLIPS: "sync-viewer-clips",
  },
}));

import { scopedTable } from "../../../test-helpers/owner-scope";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { warnUnknownImageHost } from "../../utils/image-host-warn";
import { TwurpleVideoService, twurpleVideoService } from "../twitch-video.service";

// Helper to build a fake raw video response entry
function makeRawVideo(
  overrides: Partial<{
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
  }> = {}
) {
  return {
    id: "vid-1",
    title: "Test Video",
    description: "desc",
    url: "https://twitch.tv/videos/vid-1",
    thumbnail_url: "https://thumb/%{width}x%{height}.jpg",
    view_count: 100,
    duration: "1h2m3s",
    language: "zh-tw",
    type: "archive",
    created_at: "2024-01-01T00:00:00Z",
    published_at: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

// Helper to build a fake Twurple SDK video (for syncViewerVideos)
function makeSdkVideo(
  overrides: Partial<{
    id: string;
    title: string;
    url: string;
    thumbnailUrl: string;
    views: number;
    duration: string;
    publishDate: Date;
  }> = {}
) {
  return {
    id: "vid-1",
    title: "Test Video",
    url: "https://twitch.tv/videos/vid-1",
    thumbnailUrl: "https://thumb/%{width}x%{height}.jpg",
    views: 100,
    duration: "1h2m3s",
    publishDate: new Date("2024-01-01T00:00:00Z"),
    ...overrides,
  };
}

// Helper to build a fake raw clip response entry
function makeRawClip(
  overrides: Partial<{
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
  }> = {}
) {
  return {
    id: "clip-1",
    url: "https://clips.twitch.tv/clip-1",
    embed_url: "https://clips.twitch.tv/embed/clip-1",
    creator_id: "creator-1",
    creator_name: "Creator",
    video_id: "vid-1",
    game_id: "game-1",
    title: "Test Clip",
    view_count: 500,
    created_at: "2024-01-01T00:00:00Z",
    thumbnail_url: "https://thumb/{width}x{height}.jpg",
    duration: 30,
    ...overrides,
  };
}

// Helper to build a fake Twurple SDK clip (for syncViewerClips)
function makeSdkClip(
  overrides: Partial<{
    id: string;
    creatorDisplayName: string | null;
    title: string;
    url: string;
    thumbnailUrl: string;
    views: number;
    duration: number;
    creationDate: Date;
  }> = {}
) {
  return {
    id: "clip-1",
    creatorDisplayName: "Creator",
    title: "Test Clip",
    url: "https://clips.twitch.tv/clip-1",
    thumbnailUrl: "https://thumb/%{width}x%{height}.jpg",
    views: 500,
    duration: 30,
    creationDate: new Date("2024-01-01T00:00:00Z"),
    ...overrides,
  };
}

// Build a fully-functional tx mock that operates on its own internal state
function makeTxMock(initialVideos: unknown[] = [], initialClips: unknown[] = []) {
  const tx = {
    // 資格鎖 + upsert 走 tx
    $queryRaw: jest.fn().mockResolvedValue([{ id: "streamer-1" }]),
    $executeRaw: (...args: unknown[]) => (prisma.$executeRaw as jest.Mock)(...args),
    viewerChannelVideo: {
      findMany: jest.fn().mockResolvedValue(initialVideos),
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    viewerChannelClip: {
      findMany: jest.fn().mockResolvedValue(initialClips),
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return tx;
}

describe("TwurpleVideoService", () => {
  let service: TwurpleVideoService;

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset the singleton's cached apiClient between tests
    service = new TwurpleVideoService();
    // Default $transaction behaviour: execute the callback with a fresh tx
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => {
        const tx = makeTxMock();
        return cb(tx);
      }
    );
  });

  // ──────────────────────────────────────────────────────────────
  // syncVideos
  // ──────────────────────────────────────────────────────────────
  describe("syncVideos", () => {
    it("syncs one page of videos and calls $executeRaw", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawVideo()],
        pagination: {},
      });

      await service.syncVideos("user-1", "streamer-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
      // 接線：VOD 縮圖攝入點要檢查 host（尺寸替換後的值）
      expect(warnUnknownImageHost).toHaveBeenCalledWith(
        "videoThumbnail",
        "https://thumb/320x180.jpg"
      );
    });

    // 直播中同步的 VOD 之後再同步時要更新 duration（與 url/publishedAt）
    it("upsert updates duration, url and publishedAt on conflict", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [makeRawVideo()], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");

      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const updateClause = sqlArg.strings.join("?").split("DO UPDATE SET")[1];
      expect(updateClause).toMatch(/duration = excluded\.duration/);
      expect(updateClause).toMatch(/url = excluded\.url/);
      expect(updateClause).toMatch(/"publishedAt" = excluded\."publishedAt"/);
    });

    // 剪輯完整抓取才差異刪除
    it("diff-deletes clips not in fetched list on complete fetch (HV)", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawClip({ id: "clip-1" }), makeRawClip({ id: "clip-2" })],
        pagination: {},
      });

      await service.syncClips("user-1", "streamer-1");

      // 接線：剪輯縮圖攝入點要檢查 host
      expect(warnUnknownImageHost).toHaveBeenCalledWith(
        "clipThumbnail",
        expect.stringContaining("https://thumb/")
      );
      expect(prisma.clip.deleteMany).toHaveBeenCalledWith({
        where: {
          streamerId: "streamer-1",
          twitchClipId: { notIn: ["clip-1", "clip-2"] },
          scrapedAt: { lt: expect.any(Date) },
        },
      });
    });

    it("does not diff-delete clips when first page is empty (HV)", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.clip.deleteMany).not.toHaveBeenCalled();
    });

    it("does not call $executeRaw when API returns empty data", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("normalizes thumbnail URL placeholders", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawVideo({ thumbnail_url: "https://thumb/%{width}x%{height}.jpg" })],
        pagination: {},
      });

      await service.syncVideos("user-1", "streamer-1");

      // $executeRaw receives a Prisma.Sql object; confirm it was called
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      // The normalized URL should NOT contain the placeholder tokens
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).not.toContain("%{width}");
      expect(joined).not.toContain("%{height}");
      expect(joined).toContain("320");
      expect(joined).toContain("180");
    });

    it("handles {width}/{height} placeholder variants", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawVideo({ thumbnail_url: "https://thumb/{width}x{height}.jpg" })],
        pagination: {},
      });

      await service.syncVideos("user-1", "streamer-1");

      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).not.toContain("{width}");
      expect(joined).not.toContain("{height}");
    });

    it("handles null thumbnail URL without throwing", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawVideo({ thumbnail_url: null })],
        pagination: {},
      });

      await service.syncVideos("user-1", "streamer-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it("paginates across multiple pages until no cursor is returned", async () => {
      mockCallApi
        .mockResolvedValueOnce({
          data: [makeRawVideo({ id: "vid-1" })],
          pagination: { cursor: "page2-cursor" },
        })
        .mockResolvedValueOnce({
          data: [makeRawVideo({ id: "vid-2" })],
          pagination: {},
        });

      await service.syncVideos("user-1", "streamer-1");

      expect(mockCallApi).toHaveBeenCalledTimes(2);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    });

    // 完整抓取才差異刪除
    it("diff-deletes videos not in fetched list on complete fetch (HV)", async () => {
      mockCallApi
        .mockResolvedValueOnce({
          data: [makeRawVideo({ id: "vid-1" })],
          pagination: { cursor: "c2" },
        })
        .mockResolvedValueOnce({ data: [makeRawVideo({ id: "vid-2" })], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");

      // 差異刪除加 7 天 scrapedAt 寬限（比照 clips）
      expect(prisma.video.deleteMany).toHaveBeenCalledWith({
        where: {
          streamerId: "streamer-1",
          type: "archive",
          twitchVideoId: { notIn: ["vid-1", "vid-2"] },
          scrapedAt: { lt: expect.any(Date) },
        },
      });
    });

    it("does not diff-delete when fetch is truncated at MAX_PAGES (HV)", async () => {
      mockCallApi.mockResolvedValue({
        data: [makeRawVideo({ id: "vid-x" })],
        pagination: { cursor: "more" },
      });

      await service.syncVideos("user-1", "streamer-1");

      const diffCalls = (prisma.video.deleteMany as jest.Mock).mock.calls.filter(
        (c) => c[0]?.where?.twitchVideoId
      );
      expect(diffCalls).toHaveLength(0);
    });

    it("does not diff-delete when first page is empty (HV)", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");

      const diffCalls = (prisma.video.deleteMany as jest.Mock).mock.calls.filter(
        (c) => c[0]?.where?.twitchVideoId
      );
      expect(diffCalls).toHaveLength(0);
    });

    // 少了日期條件，每次同步後都會刪光該實況主的影片
    it("cleans up only this streamer's videos older than 90 days", async () => {
      const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const videos = scopedTable([
        { id: "expired", streamerId: "streamer-1", publishedAt: daysAgo(91) },
        { id: "recent", streamerId: "streamer-1", publishedAt: daysAgo(89) },
        { id: "others-expired", streamerId: "streamer-2", publishedAt: daysAgo(91) },
      ]);
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");

      // 用刪除實際帶的 where 篩夾具列，得到會被刪掉的影片
      expect(prisma.video.deleteMany).toHaveBeenCalledTimes(1);
      const [[deletion]] = (prisma.video.deleteMany as jest.Mock).mock.calls;
      const deleted = await videos.findMany(deletion);
      expect(deleted.map((video) => video.id)).toEqual(["expired"]);
    });

    it("logs debug when old videos were deleted", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });
      (prisma.video.deleteMany as jest.Mock).mockResolvedValueOnce({ count: 5 });

      await service.syncVideos("user-1", "streamer-1");

      expect(logger.debug).toHaveBeenCalledWith(
        "TwitchVideo",
        expect.stringContaining("Cleaned up 5 videos")
      );
    });

    // Helix 不回應時 15 秒逾時往外丟，不卡住整輪同步
    it("times out when Helix never responds (NT)", async () => {
      jest.useFakeTimers();
      try {
        mockCallApi.mockReturnValueOnce(new Promise(() => {}));
        const promise = service.syncVideos("user-1", "streamer-1");
        const assertion = expect(promise).rejects.toThrow("Helix videos timed out");
        await jest.advanceTimersByTimeAsync(15000);
        await assertion;
      } finally {
        jest.useRealTimers();
      }
    });

    it("logs and rethrows errors (LR)", async () => {
      mockCallApi.mockRejectedValueOnce(new Error("API failure"));

      await expect(service.syncVideos("user-1", "streamer-1")).rejects.toThrow("API failure");

      expect(logger.error).toHaveBeenCalledWith(
        "TwitchVideo",
        expect.stringContaining("Failed to sync videos"),
        expect.any(Error)
      );
    });
  });

  // ──────────────────────────────────────────────────────────────
  // syncViewerVideos
  // ──────────────────────────────────────────────────────────────
  describe("syncViewerVideos", () => {
    it("creates new viewer videos when none exist", async () => {
      const sdkVideo = makeSdkVideo();
      mockGetVideosByUser.mockResolvedValueOnce({ data: [sdkVideo] });
      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValueOnce([]);

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("vid-1");
      expect(joined).toContain("channel-1");
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("deletes all viewer videos when incoming list is empty", async () => {
      mockGetVideosByUser.mockResolvedValueOnce({ data: [] });

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      expect(prisma.viewerChannelVideo.deleteMany).toHaveBeenCalledWith({
        where: { channelId: "channel-1" },
      });
    });

    it("does not call update when existing video has no changes", async () => {
      const publishDate = new Date("2024-01-01T00:00:00Z");
      const existing = [
        {
          id: "db-id-1",
          twitchVideoId: "vid-1",
          title: "Test Video",
          url: "https://twitch.tv/videos/vid-1",
          thumbnailUrl: "https://thumb/320x180.jpg",
          viewCount: 100,
          duration: "1h2m3s",
          publishedAt: publishDate,
        },
      ];

      mockGetVideosByUser.mockResolvedValueOnce({
        data: [
          makeSdkVideo({
            thumbnailUrl: "https://thumb/320x180.jpg",
            publishDate,
          }),
        ],
      });

      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("calls update when existing video has changed viewCount", async () => {
      const publishDate = new Date("2024-01-01T00:00:00Z");
      const existing = [
        {
          id: "db-id-1",
          twitchVideoId: "vid-1",
          title: "Test Video",
          url: "https://twitch.tv/videos/vid-1",
          thumbnailUrl: "https://thumb/320x180.jpg",
          viewCount: 50, // different from incoming (100)
          duration: "1h2m3s",
          publishedAt: publishDate,
        },
      ];

      mockGetVideosByUser.mockResolvedValueOnce({
        data: [
          makeSdkVideo({
            thumbnailUrl: "https://thumb/320x180.jpg",
            publishDate,
            views: 100,
          }),
        ],
      });

      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("vid-1");
      expect(joined).toContain("100");
    });

    it("normalizes thumbnail URL placeholders in viewer videos", async () => {
      mockGetVideosByUser.mockResolvedValueOnce({
        data: [makeSdkVideo({ thumbnailUrl: "https://thumb/%{width}x%{height}.jpg" })],
      });

      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValueOnce([]);

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("https://thumb/320x180.jpg");
      // 接線：viewer VOD 縮圖攝入點要檢查 host
      expect(warnUnknownImageHost).toHaveBeenCalledWith(
        "videoThumbnail",
        "https://thumb/320x180.jpg"
      );
    });

    it("logs and rethrows errors so the job counts failure", async () => {
      mockGetVideosByUser.mockRejectedValueOnce(new Error("SDK failure"));

      await expect(service.syncViewerVideos("channel-1", "twitch-user-1")).rejects.toThrow(
        "SDK failure"
      );

      expect(logger.error).toHaveBeenCalledWith(
        "TwitchVideo",
        expect.stringContaining("Failed to sync viewer videos"),
        expect.any(Error)
      );
    });

    it("deletes viewer videos not in the incoming list", async () => {
      const existing = [
        {
          id: "db-id-old",
          twitchVideoId: "vid-old",
          title: "Old Video",
          url: "https://twitch.tv/videos/vid-old",
          thumbnailUrl: null,
          viewCount: 10,
          duration: "30m",
          publishedAt: new Date("2023-01-01T00:00:00Z"),
        },
      ];

      mockGetVideosByUser.mockResolvedValueOnce({ data: [makeSdkVideo({ id: "vid-new" })] });

      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerVideos("channel-1", "twitch-user-1");

      expect(prisma.viewerChannelVideo.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            channelId: "channel-1",
            twitchVideoId: { notIn: ["vid-new"] },
          }),
        })
      );
    });
  });

  // ──────────────────────────────────────────────────────────────
  // syncClips
  // ──────────────────────────────────────────────────────────────
  describe("syncClips", () => {
    it("syncs one page of clips and calls $executeRaw", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawClip()],
        pagination: {},
      });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
    });

    // 剪輯完整抓取才差異刪除
    it("diff-deletes clips not in fetched list on complete fetch (HV)", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawClip({ id: "clip-1" }), makeRawClip({ id: "clip-2" })],
        pagination: {},
      });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.clip.deleteMany).toHaveBeenCalledWith({
        where: {
          streamerId: "streamer-1",
          twitchClipId: { notIn: ["clip-1", "clip-2"] },
          scrapedAt: { lt: expect.any(Date) },
        },
      });
    });

    it("does not diff-delete clips when first page is empty (HV)", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.clip.deleteMany).not.toHaveBeenCalled();
    });

    it("does not call $executeRaw when API returns empty data", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("normalizes clip thumbnail URL placeholders", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawClip({ thumbnail_url: "https://thumb/{width}x{height}.jpg" })],
        pagination: {},
      });

      await service.syncClips("user-1", "streamer-1");

      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).not.toContain("{width}");
      expect(joined).not.toContain("{height}");
      expect(joined).toContain("320");
    });

    it("handles null clip thumbnail without throwing", async () => {
      mockCallApi.mockResolvedValueOnce({
        data: [makeRawClip({ thumbnail_url: null })],
        pagination: {},
      });

      await service.syncClips("user-1", "streamer-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it("paginates across multiple pages", async () => {
      mockCallApi
        .mockResolvedValueOnce({
          data: [makeRawClip({ id: "clip-1" })],
          pagination: { cursor: "page2-cursor" },
        })
        .mockResolvedValueOnce({
          data: [makeRawClip({ id: "clip-2" })],
          pagination: {},
        });

      await service.syncClips("user-1", "streamer-1");

      expect(mockCallApi).toHaveBeenCalledTimes(2);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    });

    it("logs and rethrows errors (LR)", async () => {
      mockCallApi.mockRejectedValueOnce(new Error("clips API failure"));

      await expect(service.syncClips("user-1", "streamer-1")).rejects.toThrow("clips API failure");

      expect(logger.error).toHaveBeenCalledWith(
        "TwitchVideo",
        expect.stringContaining("Failed to sync clips"),
        expect.any(Error)
      );
    });

    it("passes broadcaster_id query param correctly", async () => {
      mockCallApi.mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncClips("user-42", "streamer-1");

      expect(mockCallApi).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ broadcaster_id: "user-42" }),
        })
      );
    });
  });

  // ──────────────────────────────────────────────────────────────
  // syncViewerClips
  // ──────────────────────────────────────────────────────────────
  describe("syncViewerClips", () => {
    it("creates new viewer clips when none exist", async () => {
      const sdkClip = makeSdkClip();
      mockGetClipsForBroadcaster.mockResolvedValueOnce({ data: [sdkClip] });
      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValueOnce([]);

      await service.syncViewerClips("channel-1", "twitch-user-1");

      // 接線：viewer 剪輯縮圖攝入點要檢查 host
      expect(warnUnknownImageHost).toHaveBeenCalledWith(
        "clipThumbnail",
        expect.stringContaining("https://thumb/")
      );
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("clip-1");
      expect(joined).toContain("channel-1");
      // 不存剪輯者名稱（刪帳清不掉）
      expect(sqlArg.values).not.toContain("Creator");
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("deletes all viewer clips when incoming list is empty", async () => {
      mockGetClipsForBroadcaster.mockResolvedValueOnce({ data: [] });

      await service.syncViewerClips("channel-1", "twitch-user-1");

      expect(prisma.viewerChannelClip.deleteMany).toHaveBeenCalledWith({
        where: { channelId: "channel-1" },
      });
    });

    it("does not call update when existing clip has no changes", async () => {
      const creationDate = new Date("2024-01-01T00:00:00Z");
      const existing = [
        {
          id: "db-clip-1",
          twitchClipId: "clip-1",
          creatorName: null, // 同步固定寫 null
          title: "Test Clip",
          url: "https://clips.twitch.tv/clip-1",
          thumbnailUrl: "https://thumb/320x180.jpg",
          viewCount: 500,
          duration: 30,
          createdAt: creationDate,
        },
      ];

      mockGetClipsForBroadcaster.mockResolvedValueOnce({
        data: [
          makeSdkClip({
            thumbnailUrl: "https://thumb/320x180.jpg",
            creationDate,
          }),
        ],
      });

      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerClips("channel-1", "twitch-user-1");

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("calls update when existing clip has changed viewCount", async () => {
      const creationDate = new Date("2024-01-01T00:00:00Z");
      const existing = [
        {
          id: "db-clip-1",
          twitchClipId: "clip-1",
          creatorName: "Creator",
          title: "Test Clip",
          url: "https://clips.twitch.tv/clip-1",
          thumbnailUrl: "https://thumb/320x180.jpg",
          viewCount: 200, // different from incoming (500)
          duration: 30,
          createdAt: creationDate,
        },
      ];

      mockGetClipsForBroadcaster.mockResolvedValueOnce({
        data: [
          makeSdkClip({
            thumbnailUrl: "https://thumb/320x180.jpg",
            creationDate,
            views: 500,
          }),
        ],
      });

      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerClips("channel-1", "twitch-user-1");

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("clip-1");
      expect(joined).toContain("500");
    });

    it("normalizes thumbnail URL placeholders in viewer clips", async () => {
      mockGetClipsForBroadcaster.mockResolvedValueOnce({
        data: [makeSdkClip({ thumbnailUrl: "https://thumb/%{width}x%{height}.jpg" })],
      });

      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValueOnce([]);

      await service.syncViewerClips("channel-1", "twitch-user-1");

      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
      const joined = sqlArg.values.join(" ");
      expect(joined).toContain("https://thumb/320x180.jpg");
    });

    it("deletes viewer clips not in the incoming list", async () => {
      const existing = [
        {
          id: "db-clip-old",
          twitchClipId: "clip-old",
          creatorName: "OldCreator",
          title: "Old Clip",
          url: "https://clips.twitch.tv/old",
          thumbnailUrl: null,
          viewCount: 10,
          duration: 15,
          createdAt: new Date("2023-01-01T00:00:00Z"),
        },
      ];

      mockGetClipsForBroadcaster.mockResolvedValueOnce({ data: [makeSdkClip({ id: "clip-new" })] });

      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValueOnce(existing);

      await service.syncViewerClips("channel-1", "twitch-user-1");

      expect(prisma.viewerChannelClip.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            channelId: "channel-1",
            twitchClipId: { notIn: ["clip-new"] },
          }),
        })
      );
    });

    it("logs and rethrows errors so the job counts failure", async () => {
      mockGetClipsForBroadcaster.mockRejectedValueOnce(new Error("SDK clips failure"));

      await expect(service.syncViewerClips("channel-1", "twitch-user-1")).rejects.toThrow(
        "SDK clips failure"
      );

      expect(logger.error).toHaveBeenCalledWith(
        "TwitchVideo",
        expect.stringContaining("Failed to sync viewer clips"),
        expect.any(Error)
      );
    });
  });

  // ──────────────────────────────────────────────────────────────
  // Exported singleton
  // ──────────────────────────────────────────────────────────────
  describe("twurpleVideoService singleton", () => {
    it("is an instance of TwurpleVideoService", () => {
      expect(twurpleVideoService).toBeInstanceOf(TwurpleVideoService);
    });
  });

  // ──────────────────────────────────────────────────────────────
  // getClient caching
  // ──────────────────────────────────────────────────────────────
  describe("getClient caching", () => {
    it("re-uses the same ApiClient across multiple calls", async () => {
      mockCallApi
        .mockResolvedValueOnce({ data: [], pagination: {} })
        .mockResolvedValueOnce({ data: [], pagination: {} });

      await service.syncVideos("user-1", "streamer-1");
      await service.syncVideos("user-1", "streamer-1");

      const { importTwurpleApi } = jest.requireMock("../../utils/esm-import") as {
        importTwurpleApi: jest.Mock;
      };
      // importTwurpleApi should only be called once even across two invocations
      expect(importTwurpleApi).toHaveBeenCalledTimes(1);
    });
  });
});
