/**
 * streamer-stats.controller.ts 單元測試
 */

jest.mock("../../../db/prisma", () => {
  // WE/TYP-2：mock 依 handler 的 select 挑欄位，select 刪欄位時
  // 回應形狀會跟著變，合約斷言才抓得到漂移（先前不管 select 回固定
  // 資料，刪欄位也不會紅）。
  const pickSelected = (
    row: Record<string, unknown>,
    args?: { select?: Record<string, boolean> }
  ) =>
    args?.select ? Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]])) : row;
  return {
    prisma: {
      viewerChannelVideo: {
        findMany: jest.fn().mockImplementation((args?: { select?: Record<string, boolean> }) =>
          Promise.resolve([
            pickSelected(
              {
                id: "v1",
                twitchVideoId: "tv1",
                title: "Video 1",
                url: "https://twitch.tv/v/1",
                thumbnailUrl: null,
                viewCount: 100,
                duration: "1h0m0s",
                publishedAt: new Date().toISOString(),
              },
              args
            ),
          ])
        ),
      },
      viewerChannelClip: {
        findMany: jest.fn().mockImplementation((args?: { select?: Record<string, boolean> }) =>
          Promise.resolve([
            pickSelected(
              {
                id: "c1",
                twitchClipId: "tc1",
                creatorName: "creator",
                title: "Clip 1",
                url: "https://clips.twitch.tv/1",
                thumbnailUrl: null,
                viewCount: 50,
                duration: 30,
                createdAt: new Date().toISOString(),
              },
              args
            ),
          ])
        ),
      },
      channel: {
        findUnique: jest.fn().mockResolvedValue({ id: "ch1" }),
      },
      streamSession: {
        findMany: jest.fn().mockResolvedValue([
          {
            startedAt: new Date(),
            title: "Stream",
            category: "Gaming",
            avgViewers: 100,
            peakViewers: 150,
            durationSeconds: 3600,
          },
        ]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    },
  };
});

jest.mock("../streamer.service", () => ({
  getStreamerGameStats: jest.fn().mockResolvedValue([{ game: "Minecraft", hours: 10 }]),
  getChannelGameStats: jest.fn().mockResolvedValue([{ game: "Fortnite", hours: 5 }]),
  getStreamerVideos: jest
    .fn()
    .mockResolvedValue({ data: [], total: 0, page: 1, limit: 20, totalPages: 0 }),
  getStreamerClips: jest
    .fn()
    .mockResolvedValue({ data: [], total: 0, page: 1, limit: 20, totalPages: 0 }),
}));

jest.mock("../../../utils/logger", () => ({
  streamerLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn().mockImplementation((_key, fn) => fn()),
    getStats: jest.fn().mockReturnValue({}),
  },
  // ZT：補 SHORT 讓 TTL 等級可斷言（MEDIUM/VERY_LONG/SHORT 對調要紅）
  CacheTTL: { SHORT: 30, MEDIUM: 300, VERY_LONG: 1800 },
  getAdaptiveTTL: jest.fn().mockReturnValue(300),
}));

jest.mock("../../../constants", () => ({
  CacheTags: {
    STREAMER_PUBLIC_GAME_STATS: "streamer:public:game_stats",
    STREAMER_PUBLIC_VIEWER_TRENDS: "streamer:public:viewer_trends",
    STREAMER_PUBLIC_STREAM_HOURLY: "streamer:public:stream_hourly",
  },
}));

jest.mock("../../../utils/request-values", () => ({
  getSingleStringValue: jest.fn((v) => (v !== undefined && v !== null ? String(v) : null)),
  getStringWithDefault: jest.fn((v, def) => (v !== undefined && v !== null ? String(v) : def)),
}));

import type { Request, Response } from "express";
import type { AuthRequest } from "../../auth/auth.middleware";
import {
  getGameStatsHandler,
  getPublicGameStatsHandler,
  getVideosHandler,
  getClipsHandler,
  getPublicVideosHandler,
  getPublicClipsHandler,
  getPublicViewerTrendsHandler,
  getPublicStreamHourlyHandler,
} from "../streamer-stats.controller";
import { prisma } from "../../../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../../utils/cache-manager";
import {
  getChannelGameStats,
  getStreamerGameStats,
  getStreamerVideos,
  getStreamerClips,
} from "../streamer.service";
import { streamerLogger } from "../../../utils/logger";
import { getSingleStringValue, getStringWithDefault } from "../../../utils/request-values";

// 第 6 輪審查 CH N2：公開端點的 getOrSetWithTags 都帶 shouldCache，null 不寫入快取
const CACHE_NON_NULL_ONLY_MATCHER = expect.objectContaining({ shouldCache: expect.any(Function) });

function getShouldCache(callIndex = 0): (value: unknown) => boolean {
  const options = (cacheManager.getOrSetWithTags as jest.Mock).mock.calls[callIndex][4] as {
    shouldCache: (value: unknown) => boolean;
  };
  return options.shouldCache;
}

function mockRes() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as unknown as Response;
  return res;
}

function mockAuthReq(overrides: Partial<AuthRequest> = {}): AuthRequest {
  return {
    user: { streamerId: "streamer-1", id: "user-1", twitchId: "tid-1", role: "streamer" },
    params: {},
    query: {},
    body: {},
    ...overrides,
  } as unknown as AuthRequest;
}

describe("streamer-stats.controller", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Restore mock implementations that may have been overridden
    (getStringWithDefault as jest.Mock).mockImplementation((v: unknown, def: string) =>
      v !== undefined && v !== null ? String(v) : def
    );
    (getSingleStringValue as jest.Mock).mockImplementation((v: unknown) =>
      v !== undefined && v !== null ? String(v) : null
    );
    // Restore cacheManager default (calls factory function)
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      (_key: string, fn: () => unknown) => fn()
    );
    // Restore prisma session default
    (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "ch1" });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date(),
        title: "Stream",
        category: "Gaming",
        avgViewers: 100,
        peakViewers: 150,
        durationSeconds: 3600,
      },
    ]);
  });

  // ====================================================
  // getGameStatsHandler
  // ====================================================
  describe("getGameStatsHandler", () => {
    it("returns game stats for valid streamer", async () => {
      const req = mockAuthReq({ query: { range: "30d" } });
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getGameStatsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
      expect(getStreamerGameStats).toHaveBeenCalledWith("streamer-1", "30d");
    });

    it("returns 403 when no streamerId (QC)", async () => {
      const req = mockAuthReq({ user: undefined });
      const res = mockRes();
      await getGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it("returns 400 for invalid range", async () => {
      const req = mockAuthReq({ query: { range: "99d" } });
      (getStringWithDefault as jest.Mock).mockReturnValue("99d");
      const res = mockRes();
      await getGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("returns 500 on error", async () => {
      (getStreamerGameStats as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = mockAuthReq({ query: { range: "7d" } });
      (getStringWithDefault as jest.Mock).mockReturnValue("7d");
      const res = mockRes();
      await getGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ====================================================
  // getPublicGameStatsHandler
  // ====================================================
  describe("getPublicGameStatsHandler", () => {
    it("returns public game stats", async () => {
      const req = {
        params: { streamerId: "ch1" },
        query: { range: "30d" },
      } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
    });

    it("returns 400 when channelId missing", async () => {
      const req = { params: { streamerId: undefined }, query: {} } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue(null);
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("returns 400 for invalid range", async () => {
      const req = {
        params: { streamerId: "ch1" },
        query: { range: "invalid" },
      } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("invalid");
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("returns 500 on error", async () => {
      const req = { params: { streamerId: "ch1" }, query: { range: "7d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("7d");
      (cacheManager.getOrSetWithTags as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    // 第 6 輪審查 CH N2：比照 viewer-trends，不存在的頻道 404、不呼叫 service、不快取
    it("returns 404 without calling the service when channel does not exist", async () => {
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
      const req = { params: { streamerId: "ghost" }, query: {} } as unknown as Request;
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
      expect(getChannelGameStats).not.toHaveBeenCalled();
      expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
        "channel:ghost:gamestats:30d",
        expect.any(Function),
        expect.any(Number),
        expect.any(Array),
        CACHE_NON_NULL_ONLY_MATCHER
      );
      const shouldCache = getShouldCache();
      expect(shouldCache(null)).toBe(false);
      expect(shouldCache([])).toBe(true);
    });

    it("returns stats for an existing channel", async () => {
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "ch1" });
      const req = { params: { streamerId: "ch1" }, query: { range: "7d" } } as unknown as Request;
      const res = mockRes();
      await getPublicGameStatsHandler(req, res);
      expect(getChannelGameStats).toHaveBeenCalledWith("ch1", "7d");
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith([{ game: "Fortnite", hours: 5 }]);
    });
  });

  // ====================================================
  // getVideosHandler
  // ====================================================
  describe("getVideosHandler", () => {
    it("returns videos for valid streamer", async () => {
      const req = mockAuthReq({ query: { page: "1", limit: "20" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("1").mockReturnValueOnce("20");
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(res.json).toHaveBeenCalled();
      expect(getStreamerVideos).toHaveBeenCalledWith("streamer-1", 20, 1);
    });

    it("caps limit at 100", async () => {
      const req = mockAuthReq({ query: { page: "1", limit: "200" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("1").mockReturnValueOnce("200");
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(getStreamerVideos).toHaveBeenCalledWith("streamer-1", 100, 1);
    });

    it("returns 403 when no streamerId (QC)", async () => {
      const req = mockAuthReq({ user: undefined });
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it("returns 500 on error", async () => {
      (getStreamerVideos as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = mockAuthReq({ query: { page: "1", limit: "20" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("1").mockReturnValueOnce("20");
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it("falls back to page 1 and limit 20 when query is not numeric", async () => {
      const req = mockAuthReq({ query: { page: "abc", limit: "def" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("abc").mockReturnValueOnce("def");
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(getStreamerVideos).toHaveBeenCalledWith("streamer-1", 20, 1);
    });

    // 第 6 輪審查 BK N2：負數 / 0 不能穿透成負 offset 或 take=0。
    it.each([
      ["-5", "-10", 1, 1],
      ["0", "0", 1, 1],
      ["3", "500", 100, 3],
      ["2", "1", 1, 2],
    ])(
      "normalizes page=%s limit=%s to limit=%i page=%i",
      async (page, limit, expLimit, expPage) => {
        const req = mockAuthReq({ query: { page, limit } });
        const res = mockRes();
        await getVideosHandler(req, res);
        expect(getStreamerVideos).toHaveBeenCalledWith("streamer-1", expLimit, expPage);
      }
    );

    // 第 6 輪審查 EL N1：超大 page 不能讓 skip 溢位回 500，要夾到上限 10000。
    it.each([
      ["100000000000000000000", "100", 100, 10000],
      ["10001", "20", 20, 10000],
      ["10000", "20", 20, 10000],
    ])("caps page=%s limit=%s to limit=%i page=%i", async (page, limit, expLimit, expPage) => {
      // 前面 "returns 500" 測試的 mockRejectedValue 不會被 clearAllMocks 清掉，這裡重設。
      (getStreamerVideos as jest.Mock).mockResolvedValueOnce({ data: [], total: 0 });
      const req = mockAuthReq({ query: { page, limit } });
      const res = mockRes();
      await getVideosHandler(req, res);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(getStreamerVideos).toHaveBeenCalledWith("streamer-1", expLimit, expPage);
    });
  });

  // ====================================================
  // getClipsHandler
  // ====================================================
  describe("getClipsHandler", () => {
    it("returns clips for valid streamer", async () => {
      const req = mockAuthReq({ query: { page: "1", limit: "10" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("1").mockReturnValueOnce("10");
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
      expect(getStreamerClips).toHaveBeenCalledWith("streamer-1", 10, 1);
    });

    it("returns 403 when no streamerId (QC)", async () => {
      const req = mockAuthReq({ user: undefined });
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it("returns 500 on error", async () => {
      (getStreamerClips as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = mockAuthReq({ query: { page: "1", limit: "10" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("1").mockReturnValueOnce("10");
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it("falls back to page 1 and limit 20 when query is not numeric", async () => {
      const req = mockAuthReq({ query: { page: "abc", limit: "def" } });
      (getStringWithDefault as jest.Mock).mockReturnValueOnce("abc").mockReturnValueOnce("def");
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(getStreamerClips).toHaveBeenCalledWith("streamer-1", 20, 1);
    });

    it("clamps negative page/limit to 1 (第 6 輪審查 BK N2)", async () => {
      const req = mockAuthReq({ query: { page: "-3", limit: "-1" } });
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(getStreamerClips).toHaveBeenCalledWith("streamer-1", 1, 1);
    });

    it("caps limit at 100 (第 6 輪審查 BK N2)", async () => {
      const req = mockAuthReq({ query: { page: "1", limit: "1000" } });
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(getStreamerClips).toHaveBeenCalledWith("streamer-1", 100, 1);
    });

    it("caps huge page at 10000 (第 6 輪審查 EL N1)", async () => {
      (getStreamerClips as jest.Mock).mockResolvedValueOnce({ data: [], total: 0 });
      const req = mockAuthReq({ query: { page: "99999999999999999999", limit: "50" } });
      const res = mockRes();
      await getClipsHandler(req, res);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(getStreamerClips).toHaveBeenCalledWith("streamer-1", 50, 10000);
    });
  });

  // ====================================================
  // getPublicVideosHandler
  // ====================================================
  describe("getPublicVideosHandler", () => {
    it("returns public videos", async () => {
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ total: 1 }));
      // WE/TYP-2：鎖住與前端 PublicChannelVideo/PublicVideoResponse
      // 一致的完整 key 集合（公開端點不回 type/createdAt）。
      const body = (res.json as jest.Mock).mock.calls[0][0];
      expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total", "totalPages"]);
      expect(Object.keys(body.data[0]).sort()).toEqual(
        [
          "duration",
          "id",
          "publishedAt",
          "thumbnailUrl",
          "title",
          "twitchVideoId",
          "url",
          "viewCount",
        ].sort()
      );
    });

    it("returns 400 when channelId missing", async () => {
      const req = { params: {} } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue(null);
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    // 第 6 輪審查 ZT：空清單才查頻道存在（不存在 404、存在回空 envelope），
    // 非空不查頻道——移 service 前先鎖查詢順序/次數。
    it("returns 404 for empty videos when channel does not exist", async () => {
      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
      const req = { params: { streamerId: "ghost" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ghost");
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
    });

    it("returns empty envelope for empty videos when channel exists", async () => {
      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValue([]);
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        data: [],
        total: 0,
        page: 1,
        limit: 6,
        totalPages: 1,
      });
    });

    it("does not query channel when videos are non-empty", async () => {
      (prisma.viewerChannelVideo.findMany as jest.Mock).mockResolvedValue([{ id: "v1" }]);
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(prisma.channel.findUnique).not.toHaveBeenCalled();
    });

    it("returns 500 on error", async () => {
      (prisma.viewerChannelVideo.findMany as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicVideosHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ====================================================
  // getPublicClipsHandler
  // ====================================================
  describe("getPublicClipsHandler", () => {
    it("returns public clips", async () => {
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ total: 1 }));
      // TY：creatorName 固定 null，不回傳刪帳者名稱
      const body = (res.json as jest.Mock).mock.calls[0][0];
      expect(body.data[0].creatorName).toBeNull();
      // WE/TYP-2：鎖住與前端 PublicChannelClip/PublicClipResponse
      // 一致的完整 key 集合（公開端點不回 embedUrl/gameId）。
      expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total", "totalPages"]);
      expect(Object.keys(body.data[0]).sort()).toEqual(
        [
          "createdAt",
          "creatorName",
          "duration",
          "id",
          "thumbnailUrl",
          "title",
          "twitchClipId",
          "url",
          "viewCount",
        ].sort()
      );
    });

    it("returns 400 when channelId missing", async () => {
      const req = { params: {} } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue(null);
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    // 第 6 輪審查 ZT：同 videos，空清單才查頻道存在。
    it("returns 404 for empty clips when channel does not exist", async () => {
      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
      const req = { params: { streamerId: "ghost" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ghost");
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
    });

    it("returns empty envelope for empty clips when channel exists", async () => {
      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValue([]);
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        data: [],
        total: 0,
        page: 1,
        limit: 6,
        totalPages: 1,
      });
    });

    it("does not query channel when clips are non-empty", async () => {
      (prisma.viewerChannelClip.findMany as jest.Mock).mockResolvedValue([{ id: "c1" }]);
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(prisma.channel.findUnique).not.toHaveBeenCalled();
    });

    it("returns 500 on error", async () => {
      (prisma.viewerChannelClip.findMany as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = { params: { streamerId: "ch1" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      const res = mockRes();
      await getPublicClipsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ====================================================
  // getPublicViewerTrendsHandler
  // ====================================================
  describe("getPublicViewerTrendsHandler", () => {
    it("returns viewer trends", async () => {
      const req = { params: { streamerId: "ch1" }, query: { range: "30d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
    });

    it("returns viewer trends for 7d range", async () => {
      const req = { params: { streamerId: "ch1" }, query: { range: "7d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("7d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
    });

    it("returns viewer trends for 90d range", async () => {
      const req = { params: { streamerId: "ch1" }, query: { range: "90d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("90d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.json).toHaveBeenCalled();
    });

    it("returns 400 when channelId missing", async () => {
      const req = { params: {}, query: {} } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue(null);
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    // 第 6 輪審查 BK N3：range 白名單，非法值不能被當成 30d 並污染快取 key。
    it.each(["14d", "abc", "30D", ""])("returns 400 for invalid range %p", async (range) => {
      const req = { params: { streamerId: "ch1" }, query: { range } } as unknown as Request;
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Invalid range parameter.",
        code: "BAD_REQUEST",
      });
      expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
    });

    it("defaults to 30d and uses the normalized range in the cache key", async () => {
      const req = { params: { streamerId: "ch1" }, query: {} } as unknown as Request;
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
        "channel:ch1:viewertrends:30d",
        expect.any(Function),
        expect.any(Number),
        expect.any(Array),
        CACHE_NON_NULL_ONLY_MATCHER
      );
    });

    // 第 6 輪審查 BS：不存在的 channel 回 404（以前 throw 變 500），且不查 session
    it("returns 404 when channel does not exist", async () => {
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
      const req = {
        params: { streamerId: "notexist" },
        query: { range: "30d" },
      } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("notexist");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
      expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
      expect(streamerLogger.error).not.toHaveBeenCalled();
    });

    it("returns 200 with [] for an existing channel without sessions", async () => {
      (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "ch1" });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
      const req = { params: { streamerId: "ch1" }, query: { range: "30d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it("returns 500 on unexpected error", async () => {
      (prisma.channel.findUnique as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = { params: { streamerId: "ch1" }, query: { range: "30d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it("uses fallback values for null title/category/viewer fields", async () => {
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          id: "sess-1",
          startedAt: new Date("2026-01-02T10:00:00Z"),
          title: null,
          category: null,
          avgViewers: null,
          peakViewers: null,
          durationSeconds: null,
        },
      ]);
      const req = { params: { streamerId: "ch1" }, query: { range: "30d" } } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
      (getStringWithDefault as jest.Mock).mockReturnValue("30d");
      const res = mockRes();
      await getPublicViewerTrendsHandler(req, res);
      const data = (res.json as jest.Mock).mock.calls[0][0] as Array<{
        title: string;
        category: string;
        avgViewers: number;
        peakViewers: number;
        durationHours: number;
      }>;
      expect(data[0]).toMatchObject({
        // 第 6 輪審查 BO N1：公開 viewer-trends 也帶 sessionId
        sessionId: "sess-1",
        title: "Untitled",
        category: "Uncategorized", // UY
        avgViewers: 0,
        peakViewers: 0,
        durationHours: 0,
      });
    });
  });

  // 第 6 輪審查 ZT：date 格式 YYYY-MM-DD（非完整 ISO）、快取 tags 精確值與
  // TTL 等級（MEDIUM）——移 service 前鎖定，tags 對調/TTL 對調要紅。
  it("formats trend date as YYYY-MM-DD with exact cache tags and MEDIUM ttl", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        id: "sess-1",
        startedAt: new Date("2026-01-02T10:00:00Z"),
        title: "Stream",
        category: "Gaming",
        avgViewers: 100,
        peakViewers: 150,
        durationSeconds: 3600,
      },
    ]);
    const req = { params: { streamerId: "ch1" }, query: { range: "30d" } } as unknown as Request;
    (getSingleStringValue as jest.Mock).mockReturnValue("ch1");
    (getStringWithDefault as jest.Mock).mockReturnValue("30d");
    const res = mockRes();
    await getPublicViewerTrendsHandler(req, res);
    const data = (res.json as jest.Mock).mock.calls[0][0] as Array<{ date: string }>;
    expect(data[0].date).toBe("2026-01-02");
    const call = (cacheManager.getOrSetWithTags as jest.Mock).mock.calls[0];
    expect(call[3]).toEqual(["channel:ch1", "streamer:public:viewer_trends"]);
    expect(getAdaptiveTTL).toHaveBeenCalledWith(CacheTTL.MEDIUM, cacheManager);
  });

  // ====================================================
  // getPublicStreamHourlyHandler
  // ====================================================
  describe("getPublicStreamHourlyHandler", () => {
    it("returns 400 when channelId or date missing", async () => {
      const req = { params: {}, query: {} } as unknown as Request;
      (getSingleStringValue as jest.Mock).mockReturnValue(null);
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    // 第 6 輪審查 BK N3：date 必須是 YYYY-MM-DD 且為真實日期。
    // 第 6 輪審查 BO N1：另相容舊前端的 UTC ISO timestamp，但非 UTC / 無效時間仍拒絕。
    it.each([
      "2026-02-30",
      "2026-13-01",
      "2026-1-1",
      "not-a-date",
      "2026-01-01T00:00:00",
      "2026-01-01T25:00:00Z",
    ])("returns 400 for invalid date %p", async (date) => {
      const req = { params: { streamerId: "ch1" }, query: { date } } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
      expect(prisma.streamSession.findFirst).not.toHaveBeenCalled();
    });

    it("accepts a real leap day", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2028-02-29" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it("returns empty array when no session found", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it("returns real metrics when session has metrics", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "s1",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        durationSeconds: 3600,
        avgViewers: 100,
        peakViewers: 150,
        metrics: [
          { timestamp: new Date("2026-01-01T10:00:00Z"), viewerCount: 100 },
          { timestamp: new Date("2026-01-01T10:30:00Z"), viewerCount: 120 },
        ],
      });
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.json).toHaveBeenCalled();
      const data = (res.json as jest.Mock).mock.calls[0][0] as Array<{ viewers: number }>;
      expect(data.length).toBe(2);
    });

    it("uses fallback simulation when no metrics but has duration/avg", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "s1",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        durationSeconds: 7200,
        avgViewers: 100,
        peakViewers: 150,
        metrics: [],
      });
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.json).toHaveBeenCalled();
      const data = (res.json as jest.Mock).mock.calls[0][0] as Array<{ viewers: number }>;
      expect(data.length).toBeGreaterThan(0);
    });

    it("uses avg * 1.2 as peak fallback when peakViewers is null", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "s1",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        durationSeconds: 3600,
        avgViewers: 100,
        peakViewers: null,
        metrics: [],
      });
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      const data = (res.json as jest.Mock).mock.calls[0][0] as Array<{ viewers: number }>;
      expect(data.length).toBe(1);
      expect(data[0].viewers).toBeGreaterThan(0);
    });

    it("returns empty array when session has no durationSeconds", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "s1",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        durationSeconds: null,
        avgViewers: null,
        peakViewers: null,
        metrics: [],
      });
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    // 第 6 輪審查 BO N1：sessionId 路徑
    describe("sessionId", () => {
      const sessionRow = (id: string, startedAt: string) => ({
        id,
        startedAt: new Date(startedAt),
        // 第 6 輪審查 HH/HM：已結束場次快取鍵帶 endedAt 版本（進行中才是 :live 短 TTL）
        endedAt: new Date(new Date(startedAt).getTime() + 3600_000),
        durationSeconds: 3600,
        avgViewers: 100,
        peakViewers: 150,
        metrics: [{ timestamp: new Date(startedAt), viewerCount: id === "s2" ? 222 : 111 }],
      });

      it("queries by id scoped to the channel and caches per session", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(
          sessionRow("s2", "2026-01-01T18:00:00Z")
        );
        const req = {
          params: { streamerId: "ch1" },
          query: { sessionId: "s2", date: "2026-01-01" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(prisma.streamSession.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: "s2", channelId: "ch1" } })
        );
        expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
          `channel:ch1:streamhourly:session:s2:ended:${new Date("2026-01-01T19:00:00Z").getTime()}`,
          expect.any(Function),
          expect.any(Number),
          expect.any(Array),
          CACHE_NON_NULL_ONLY_MATCHER
        );
        expect(res.json).toHaveBeenCalledWith([
          { timestamp: "2026-01-01T18:00:00.000Z", viewers: 222 },
        ]);
      });

      it("returns 404 when session does not exist or belongs to another channel", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
        const req = {
          params: { streamerId: "ch1" },
          query: { sessionId: "other-channel-session" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          error: "Session not found",
          code: "SESSION_NOT_FOUND",
        });
      });

      it.each(["a b", "x".repeat(65), "s1;drop", "../s1"])(
        "returns 400 for malformed sessionId %p",
        async (sessionId) => {
          const req = { params: { streamerId: "ch1" }, query: { sessionId } } as unknown as Request;
          const res = mockRes();
          await getPublicStreamHourlyHandler(req, res);
          expect(res.status).toHaveBeenCalledWith(400);
          expect(prisma.streamSession.findFirst).not.toHaveBeenCalled();
        }
      );
    });

    // 第 6 輪審查 BO N1：舊前端傳完整 ISO timestamp（BFF ViewerTrendPoint.date）
    it("accepts legacy full ISO timestamp and searches from that instant", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01T18:00:00.000Z" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.status).not.toHaveBeenCalled();
      expect(prisma.streamSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            channelId: "ch1",
            startedAt: {
              gte: new Date("2026-01-01T18:00:00.000Z"),
              lt: new Date("2026-01-02T18:00:00.000Z"),
            },
          },
        })
      );
      expect(res.json).toHaveBeenCalledWith([]);
    });

    // 第 6 輪審查 CH N2：date 分支先查場次 id 再走 session 快取鍵，不再有 date 快取鍵
    describe("date branch cache normalization (第 6 輪審查 CH N2)", () => {
      const session = {
        id: "s9",
        startedAt: new Date("2026-01-01T18:00:00Z"),
        endedAt: new Date("2026-01-01T19:00:00Z"),
        durationSeconds: 3600,
        avgViewers: 100,
        peakViewers: 150,
        metrics: [{ timestamp: new Date("2026-01-01T18:00:00Z"), viewerCount: 99 }],
      };

      it.each(["2026-01-01", "2026-01-01T17:59:59.999Z", "2026-01-01T18:00:00.000Z"])(
        "date %p resolves to the session cache key",
        async (date) => {
          (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(session);
          const req = { params: { streamerId: "ch1" }, query: { date } } as unknown as Request;
          const res = mockRes();
          await getPublicStreamHourlyHandler(req, res);
          expect(prisma.streamSession.findFirst).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ select: { id: true }, orderBy: { startedAt: "asc" } })
          );
          expect(cacheManager.getOrSetWithTags).toHaveBeenCalledTimes(1);
          expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
            `channel:ch1:streamhourly:session:s9:ended:${new Date("2026-01-01T19:00:00Z").getTime()}`,
            expect.any(Function),
            expect.any(Number),
            expect.any(Array),
            CACHE_NON_NULL_ONLY_MATCHER
          );
          expect(res.json).toHaveBeenCalledWith([
            { timestamp: "2026-01-01T18:00:00.000Z", viewers: 99 },
          ]);
        }
      );

      it("returns 404 without caching when channel does not exist", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
        const req = {
          params: { streamerId: "ghost" },
          query: { date: "2026-01-01" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          error: "Channel not found",
          code: "CHANNEL_NOT_FOUND",
        });
        expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
      });

      it("returns [] without caching for an existing channel with no session that day", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "ch1" });
        const req = {
          params: { streamerId: "ch1" },
          query: { date: "2026-01-01" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith([]);
        expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
      });

      // 第 6 輪審查 ZT：date 分支競態——match 查到場次後 meta/metrics 查無
      // （場次被刪）回 200 []，不是 404，且不查頻道。移 service 時
      // ?? [] 拿掉會變 404，此測試鎖定。
      it("returns [] when matched session disappears before meta query", async () => {
        (prisma.streamSession.findFirst as jest.Mock)
          .mockResolvedValueOnce({ id: "s9" })
          .mockResolvedValueOnce(null);
        const req = {
          params: { streamerId: "ch1" },
          query: { date: "2026-01-01" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith([]);
        expect(prisma.channel.findUnique).not.toHaveBeenCalled();
      });

      it("returns [] when matched session disappears before metrics query", async () => {
        (prisma.streamSession.findFirst as jest.Mock)
          .mockResolvedValueOnce({ id: "s9" })
          .mockResolvedValueOnce({ endedAt: new Date("2026-01-01T19:00:00Z") })
          .mockResolvedValueOnce(null);
        const req = {
          params: { streamerId: "ch1" },
          query: { date: "2026-01-01" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith([]);
        expect(prisma.channel.findUnique).not.toHaveBeenCalled();
      });

      // 第 6 輪審查 ZT：進行中場次走 :live 鍵 + SHORT TTL、已結束走 VERY_LONG，
      // tags 精確值——TTL 等級對調要紅。
      it("uses live cache key with SHORT ttl for an ongoing session", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
          id: "sLive",
          startedAt: new Date("2026-01-01T18:00:00Z"),
          endedAt: null,
          durationSeconds: null,
          avgViewers: null,
          peakViewers: null,
          metrics: [{ timestamp: new Date("2026-01-01T18:00:00Z"), viewerCount: 42 }],
        });
        const req = {
          params: { streamerId: "ch1" },
          query: { sessionId: "sLive" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        const call = (cacheManager.getOrSetWithTags as jest.Mock).mock.calls[0];
        expect(call[0]).toBe("channel:ch1:streamhourly:session:sLive:live");
        expect(call[3]).toEqual(["channel:ch1", "streamer:public:stream_hourly"]);
        expect(getAdaptiveTTL).toHaveBeenCalledWith(CacheTTL.SHORT, cacheManager);
        expect(res.json).toHaveBeenCalledWith([
          { timestamp: "2026-01-01T18:00:00.000Z", viewers: 42 },
        ]);
      });

      it("uses VERY_LONG ttl for an ended session", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(session);
        const req = {
          params: { streamerId: "ch1" },
          query: { sessionId: "s9" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(getAdaptiveTTL).toHaveBeenCalledWith(CacheTTL.VERY_LONG, cacheManager);
        expect(getAdaptiveTTL).not.toHaveBeenCalledWith(CacheTTL.SHORT, cacheManager);
      });

      it("sessionId 404 results are not written to cache", async () => {
        (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
        const req = {
          params: { streamerId: "ch1" },
          query: { sessionId: "nope" },
        } as unknown as Request;
        const res = mockRes();
        await getPublicStreamHourlyHandler(req, res);
        expect(res.status).toHaveBeenCalledWith(404);
        // 第 6 輪審查 HH：先查 meta，場次不存在直接回 null，根本不進快取
        expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
      });
    });

    it("returns 500 on error", async () => {
      (prisma.streamSession.findFirst as jest.Mock).mockRejectedValue(new Error("fail"));
      const req = {
        params: { streamerId: "ch1" },
        query: { date: "2026-01-01" },
      } as unknown as Request;
      const res = mockRes();
      await getPublicStreamHourlyHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });
});
