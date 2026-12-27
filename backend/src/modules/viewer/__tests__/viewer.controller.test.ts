import type { PartialWithUndefined } from "../../../utils/omit-undefined";
import type { Response } from "express";

import type { AuthRequest } from "../../auth/auth.middleware";
import { fake } from "../../../../test-helpers/private-access";
import { CacheTags } from "../../../constants";
import { ViewerController } from "../viewer.controller";
import { getChannelGameStatsAndViewerTrendsForRange } from "../../streamer/streamer.service";
import { getAdaptiveTTL, cacheManager, CacheTTL } from "../../../utils/cache-manager";
import { logger } from "../../../utils/logger";
import { getViewerMessageStats } from "../viewer-message-stats.service";
import { getChannelStats, getFollowedChannels, recordConsent } from "../viewer.service";
import { BffTimeoutError } from "../../../utils/errors";

jest.mock("../viewer.service", () => ({
  recordConsent: jest.fn(),
  getChannelStats: jest.fn(),
  getFollowedChannels: jest.fn(),
}));

jest.mock("../viewer-message-stats.service", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { z } = require("zod") as typeof import("zod");
  return {
    getViewerMessageStats: jest.fn(),
    viewerMessageStatsResultSchema: z.unknown(),
  };
});

jest.mock("../../../services/privacy-consent.service", () => ({
  CURRENT_CONSENT_VERSION: 2,
  privacyConsentService: {
    getCollectSettings: jest.fn().mockResolvedValue({
      collectDailyWatchTime: true,
      collectWatchTimeDistribution: true,
      collectMonthlyAggregates: true,
      collectChatMessages: true,
      collectInteractions: true,
      collectInteractionFrequency: true,
      collectBadgeProgress: true,
      collectFootprintData: true,
      collectRankings: true,
      collectRadarAnalysis: true,
    }),
  },
}));

jest.mock("../../../services/follow-sync.service", () => ({
  triggerFollowSyncAfterConsent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../streamer/streamer.service", () => ({
  getChannelGameStatsAndViewerTrendsForRange: jest.fn(),
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(),
  },
  CacheTTL: {
    MEDIUM: 180,
  },
  getAdaptiveTTL: jest.fn(),
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

type MockResponse = Response & {
  status: jest.Mock;
  json: jest.Mock;
};

function makeRes(): MockResponse {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  } as unknown as MockResponse;

  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

function makeReq(overrides: PartialWithUndefined<AuthRequest> = {}): AuthRequest {
  return {
    params: {},
    query: {},
    body: {},
    ...overrides,
  } as AuthRequest;
}

const mockedRecordConsent = recordConsent as jest.MockedFunction<typeof recordConsent>;
const mockedGetChannelStats = getChannelStats as jest.MockedFunction<typeof getChannelStats>;
const mockedGetFollowedChannels = getFollowedChannels as jest.MockedFunction<
  typeof getFollowedChannels
>;
const mockedGetViewerMessageStats = getViewerMessageStats as jest.MockedFunction<
  typeof getViewerMessageStats
>;
const mockedGetChannelGameStatsAndViewerTrendsForRange =
  getChannelGameStatsAndViewerTrendsForRange as jest.MockedFunction<
    typeof getChannelGameStatsAndViewerTrendsForRange
  >;
const mockedGetAdaptiveTTL = getAdaptiveTTL as jest.MockedFunction<typeof getAdaptiveTTL>;
const mockedCacheManager = cacheManager as jest.Mocked<typeof cacheManager>;
const mockedLogger = logger as jest.Mocked<typeof logger>;

describe("ViewerController", () => {
  let controller: ViewerController;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetAdaptiveTTL.mockReturnValue(120);
    mockedCacheManager.getOrSetWithTags.mockImplementation(
      async (_key, factory) => await factory()
    );
    controller = new ViewerController();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("consent", () => {
    it("returns 403 when user is missing or invalid", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await controller.consent(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
      expect(mockedRecordConsent).not.toHaveBeenCalled();
    });

    it("allows streamer role with viewerId (login JWTs are always streamer)", async () => {
      mockedRecordConsent.mockResolvedValue({
        id: "viewer-1",
        consentedAt: new Date("2026-01-01T00:00:00.000Z"),
        consentVersion: 2,
      } as Awaited<ReturnType<typeof recordConsent>>);
      const req = makeReq({
        user: { viewerId: "viewer-1", role: "streamer" } as AuthRequest["user"],
        body: { consented: true },
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(mockedRecordConsent).toHaveBeenCalledWith("viewer-1", expect.any(Object));
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it("returns 403 when viewerId is missing", async () => {
      const req = makeReq({
        user: { role: "viewer" } as AuthRequest["user"],
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
      expect(mockedRecordConsent).not.toHaveBeenCalled();
    });

    it("returns 400 when consent is not provided", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1", role: "viewer" } as AuthRequest["user"],
        body: { consented: false },
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: "consent is required", code: "BAD_REQUEST" });
      expect(mockedRecordConsent).not.toHaveBeenCalled();
    });

    it("returns 400 when request body is undefined", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1", role: "viewer" } as AuthRequest["user"],
        body: undefined,
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: "consent is required", code: "BAD_REQUEST" });
      expect(mockedRecordConsent).not.toHaveBeenCalled();
    });

    it("records consent with default version and returns payload", async () => {
      mockedRecordConsent.mockResolvedValue({
        id: "viewer-1",
        consentedAt: new Date("2026-01-01T00:00:00.000Z"),
        consentVersion: 2,
      } as Awaited<ReturnType<typeof recordConsent>>);

      const req = makeReq({
        user: { viewerId: "viewer-1", role: "viewer" } as AuthRequest["user"],
        body: { consented: true },
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(mockedRecordConsent).toHaveBeenCalledWith("viewer-1", expect.any(Object));
      expect(res.json).toHaveBeenCalledWith({
        viewerId: "viewer-1",
        consentedAt: new Date("2026-01-01T00:00:00.000Z"),
        consentVersion: 2,
      });
    });

    it("records consent with explicit consent version", async () => {
      mockedRecordConsent.mockResolvedValue({
        id: "viewer-1",
        consentedAt: new Date("2026-02-01T00:00:00.000Z"),
        consentVersion: 2,
      } as Awaited<ReturnType<typeof recordConsent>>);

      const req = makeReq({
        user: { viewerId: "viewer-1", role: "viewer" } as AuthRequest["user"],
        body: { consented: true, consentVersion: 2 },
      });
      const res = makeRes();

      await controller.consent(req, res);

      expect(mockedRecordConsent).toHaveBeenCalledWith("viewer-1", expect.any(Object));
      expect(res.json).toHaveBeenCalledWith({
        viewerId: "viewer-1",
        consentedAt: new Date("2026-02-01T00:00:00.000Z"),
        consentVersion: 2,
      });
    });

    it("propagates service errors", async () => {
      mockedRecordConsent.mockRejectedValue(new Error("DB failed"));

      const req = makeReq({
        user: { viewerId: "viewer-1", role: "viewer" } as AuthRequest["user"],
        body: { consented: true, consentVersion: 2 },
      });
      const res = makeRes();

      await expect(controller.consent(req, res)).rejects.toThrow("DB failed");
    });
  });

  describe("getChannelStats", () => {
    it("returns 403 when viewer profile is missing", async () => {
      const req = makeReq({ user: undefined, params: { channelId: "channel-1" } });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Forbidden: No viewer profile",
        code: "FORBIDDEN",
      });
      expect(mockedGetChannelStats).not.toHaveBeenCalled();
    });

    it("returns 400 when channelId is missing", async () => {
      const req = makeReq({ user: { viewerId: "viewer-1" } as AuthRequest["user"], params: {} });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel ID is required",
        code: "BAD_REQUEST",
      });
    });

    it("returns 400 for invalid date format", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2026-99-01", endDate: "2026-01-02" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Invalid date format. Use YYYY-MM-DD",
        code: "BAD_REQUEST",
      });
    });

    // 超出範圍年份與只傳一邊都要回 400，不再變 500 或靜默退回 days
    it.each([
      [{ startDate: "-100000-01-01", endDate: "-100000-01-02" }],
      [{ startDate: "0000-01-01", endDate: "0000-01-02" }],
      [{ startDate: "9999-12-30", endDate: "9999-12-31" }],
      [{ startDate: "2026-01-01T00:00:00Z", endDate: "2026-01-02" }],
    ])("returns 400 for out-of-range or non-date range %o", async (query) => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query,
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Invalid date format. Use YYYY-MM-DD",
        code: "BAD_REQUEST",
      });
      expect(mockedGetChannelStats).not.toHaveBeenCalled();
    });

    it("returns 400 when only one of startDate/endDate is given", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2026-01-01" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "startDate and endDate are both required",
        code: "BAD_REQUEST",
      });
      expect(mockedGetChannelStats).not.toHaveBeenCalled();
    });

    it("returns 400 when startDate is after endDate", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2026-02-01", endDate: "2026-01-01" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "startDate must be before endDate",
        code: "BAD_REQUEST",
      });
    });

    it("returns 400 for invalid days", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "0" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "days must be between 1 and 365",
        code: "BAD_REQUEST",
      });
    });

    it("returns stats for days-based query", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "30" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(mockedGetChannelStats).toHaveBeenCalledWith(
        "viewer-1",
        "channel-1",
        30,
        undefined,
        undefined
      );
      expect(res.json).toHaveBeenCalledWith({
        dailyStats: [],
        hiddenSections: [],
        timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
      });
    });

    // 頻道不存在回 404，不回 200 假零資料
    it("returns 404 when the channel does not exist", async () => {
      mockedGetChannelStats.mockResolvedValue({
        dailyStats: [],
        timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        channel: null,
      } as unknown as Awaited<ReturnType<typeof getChannelStats>>);

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "missing" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
    });

    it("returns stats for date-range query", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2026-01-01", endDate: "2026-01-31" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(mockedGetChannelStats).toHaveBeenCalledTimes(1);
      expect(mockedGetChannelStats.mock.calls[0]![0]).toBe("viewer-1");
      expect(mockedGetChannelStats.mock.calls[0]![1]).toBe("channel-1");
      expect(mockedGetChannelStats.mock.calls[0]![2]).toBeUndefined();
      expect(mockedGetChannelStats.mock.calls[0]![3]).toBeInstanceOf(Date);
      expect(mockedGetChannelStats.mock.calls[0]![4]).toBeInstanceOf(Date);
    });

    it("returns 400 when custom range exceeds 365 days", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2025-01-01", endDate: "2026-01-02" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Date range must not exceed 365 days",
        code: "BAD_REQUEST",
      });
      expect(mockedGetChannelStats).not.toHaveBeenCalled();
    });

    it("accepts a custom range of exactly 365 days", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2025-01-01", endDate: "2026-01-01", days: 365 },
        })
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { startDate: "2025-01-01", endDate: "2026-01-01" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(mockedGetChannelStats).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith({
        dailyStats: [],
        hiddenSections: [],
        timeRange: { startDate: "2025-01-01", endDate: "2026-01-01", days: 365 },
      });
    });

    it("logs warning for slow queries", async () => {
      const nowSpy = jest.spyOn(Date, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1251);
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        "ViewerAPI",
        "查詢偏慢：頻道 channel-1 耗時 251ms"
      );
      nowSpy.mockRestore();
    });

    it("live=true 只抓直播中頻道", async () => {
      mockedGetFollowedChannels.mockResolvedValue([]);
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        query: { live: "true" },
      });
      const res = makeRes();

      await controller.getChannels(req, res);

      expect(mockedGetFollowedChannels).toHaveBeenCalledWith("viewer-1", { liveOnly: true });
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it("returns 500 when service throws", async () => {
      mockedGetChannelStats.mockRejectedValue(new Error("query failed"));

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelStats(req, res);

      expect(mockedLogger.error).toHaveBeenCalledWith(
        "ViewerAPI",
        "取得觀眾統計失敗",
        expect.any(Error)
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal Server Error",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("getChannels", () => {
    it("returns 403 when viewer profile is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await controller.getChannels(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
      expect(mockedGetFollowedChannels).not.toHaveBeenCalled();
    });

    it("returns followed channels", async () => {
      mockedGetFollowedChannels.mockResolvedValue([
        {
          id: "channel-1",
          channelName: "test-channel",
          displayName: "Test Channel",
          avatarUrl: "https://example.com/avatar.jpg",
          category: "Just Chatting",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          followedAt: null,
          tags: [],
          lastWatched: null,
          totalWatchMinutes: 0,
          messageCount: 0,
          isExternal: false,
        },
      ]);

      const req = makeReq({ user: { viewerId: "viewer-1" } as AuthRequest["user"] });
      const res = makeRes();

      await controller.getChannels(req, res);

      expect(mockedGetFollowedChannels).toHaveBeenCalledWith("viewer-1", { liveOnly: false });
      expect(res.json).toHaveBeenCalledWith([
        expect.objectContaining({ id: "channel-1", channelName: "test-channel" }),
      ]);
    });

    it("live=true 只抓直播中頻道", async () => {
      mockedGetFollowedChannels.mockResolvedValue([]);
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        query: { live: "true" },
      });
      const res = makeRes();

      await controller.getChannels(req, res);

      expect(mockedGetFollowedChannels).toHaveBeenCalledWith("viewer-1", { liveOnly: true });
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it("returns 500 when service throws", async () => {
      mockedGetFollowedChannels.mockRejectedValue(new Error("failed"));

      const req = makeReq({ user: { viewerId: "viewer-1" } as AuthRequest["user"] });
      const res = makeRes();

      await controller.getChannels(req, res);

      expect(mockedLogger.error).toHaveBeenCalledWith(
        "ViewerAPI",
        "取得觀眾頻道列表失敗",
        expect.any(Error)
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal Server Error",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("getChannelDetailAll", () => {
    it("returns 403 when viewer profile is missing", async () => {
      const req = makeReq({ user: undefined, params: { channelId: "channel-1" } });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Forbidden: No viewer profile",
        code: "FORBIDDEN",
      });
    });

    it("returns 400 when channelId is missing", async () => {
      const req = makeReq({ user: { viewerId: "viewer-1" } as AuthRequest["user"], params: {} });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel ID is required",
        code: "BAD_REQUEST",
      });
    });

    it("returns 400 for invalid days", async () => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "366" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "days must be between 1 and 365",
        code: "BAD_REQUEST",
      });
      expect(mockedCacheManager.getOrSetWithTags).not.toHaveBeenCalled();
    });

    // 超出範圍年份回 400 且不進快取，不再以 200 + null 掩蓋
    it.each([
      [{ startDate: "0000-01-01", endDate: "0000-01-02" }],
      [{ startDate: "9999-12-30", endDate: "9999-12-31" }],
    ])("returns 400 for out-of-range custom range %o", async (query) => {
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query,
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Invalid date format. Use YYYY-MM-DD",
        code: "BAD_REQUEST",
      });
      expect(mockedCacheManager.getOrSetWithTags).not.toHaveBeenCalled();
    });

    it("returns aggregated payload on success and uses cache tags", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [{ date: "2026-01-01", watchHours: 1, messageCount: 2, emoteCount: 3 }],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 10 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [
          {
            gameName: "A",
            totalHours: 1,
            percentage: 100,
            streamCount: 1,
            avgViewers: 10,
            peakViewers: 20,
          },
        ],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "30" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedGetAdaptiveTTL).toHaveBeenCalledWith(CacheTTL.MEDIUM, cacheManager);
      expect(mockedCacheManager.getOrSetWithTags).toHaveBeenCalledWith(
        "channel-detail-all:viewer-1:channel-1:30d",
        expect.any(Function),
        120,
        ["viewer:viewer-1", "channel:channel-1", CacheTags.VIEWER_BFF],
        { shouldCache: expect.any(Function), schema: expect.anything() }
      );
      // 全部成功時可寫快取
      const options = mockedCacheManager.getOrSetWithTags.mock.calls[0]![4] as {
        shouldCache: (value: unknown) => boolean;
      };
      expect(options.shouldCache({})).toBe(true);
      expect(mockedGetChannelStats).toHaveBeenCalledWith(
        "viewer-1",
        "channel-1",
        30,
        undefined,
        undefined
      );
      expect(mockedGetChannelGameStatsAndViewerTrendsForRange).toHaveBeenCalledWith(
        "channel-1",
        expect.any(Date),
        expect.any(Date)
      );
      expect(res.json).toHaveBeenCalledWith({
        channelStats: expect.any(Object),
        messageStats: expect.any(Object),
        gameStats: expect.any(Array),
        viewerTrends: expect.any(Array),
        hiddenSections: [],
        partialFailures: [],
      });
    });

    it("passes custom start/end dates through BFF instead of recent days (BE)", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-10", days: 9 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 0 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });
      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "10", startDate: "2026-01-01", endDate: "2026-01-10" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedCacheManager.getOrSetWithTags).toHaveBeenCalledWith(
        "channel-detail-all:viewer-1:channel-1:custom:2026-01-01:2026-01-10",
        expect.any(Function),
        120,
        expect.any(Array),
        expect.any(Object)
      );
      expect(mockedGetChannelStats).toHaveBeenCalledWith(
        "viewer-1",
        "channel-1",
        10,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-10T00:00:00.000Z")
      );
      expect(mockedGetChannelGameStatsAndViewerTrendsForRange).toHaveBeenCalledWith(
        "channel-1",
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-11T00:00:00.000Z")
      );
    });

    // channelStats 顯示頻道不存在時回 404 且不寫快取
    it("returns 404 and does not cache when the channel does not exist", async () => {
      mockedGetChannelStats.mockResolvedValue({
        dailyStats: [],
        timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        channel: null,
      } as unknown as Awaited<ReturnType<typeof getChannelStats>>);
      mockedGetViewerMessageStats.mockResolvedValue(
        {} as Awaited<ReturnType<typeof getViewerMessageStats>>
      );
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "missing" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel not found",
        code: "CHANNEL_NOT_FOUND",
      });
      const options = mockedCacheManager.getOrSetWithTags.mock.calls[0]![4] as {
        shouldCache: (value: unknown) => boolean;
      };
      expect(options.shouldCache({ channelStats: { channel: null } })).toBe(false);
      expect(options.shouldCache({ channelStats: { channel: { id: "c" } } })).toBe(true);
    });

    it("TK: returns 503 when main channel stats fail", async () => {
      mockedGetChannelStats.mockRejectedValue(new Error("stats-fail"));
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 10 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockRejectedValue(
        new Error("analytics-fail")
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(mockedLogger.warn).toHaveBeenCalledWith("BFF", "取得頻道統計失敗", expect.any(Error));
      expect(mockedLogger.warn).toHaveBeenCalledWith(
        "BFF",
        "取得頻道分析資料失敗",
        expect.any(Error)
      );
    });

    it("logs warning and returns null messageStats when message stats source fails", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );
      mockedGetViewerMessageStats.mockRejectedValue(new Error("messages-fail"));
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(res.json).toHaveBeenCalledWith({
        channelStats: expect.any(Object),
        messageStats: null,
        gameStats: expect.any(Array),
        viewerTrends: expect.any(Array),
        hiddenSections: [],
        // 部分失敗明確標示，前端顯示提示不消失
        partialFailures: ["messageStats"],
      });
      const options = mockedCacheManager.getOrSetWithTags.mock.calls[0]![4] as {
        shouldCache: (value: unknown) => boolean;
      };
      expect(options.shouldCache({})).toBe(false);
      expect(mockedLogger.warn).toHaveBeenCalledWith("BFF", "取得訊息統計失敗", expect.any(Error));
    });

    it("maps days=7 to a 7-day date range", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-07", days: 7 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 1 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "7" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedGetChannelGameStatsAndViewerTrendsForRange).toHaveBeenCalledWith(
        "channel-1",
        expect.any(Date),
        expect.any(Date)
      );
    });

    it("maps days=90 to a 90-day date range", async () => {
      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-03-31", days: 90 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 1 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "90" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedGetChannelGameStatsAndViewerTrendsForRange).toHaveBeenCalledWith(
        "channel-1",
        expect.any(Date),
        expect.any(Date)
      );
    });

    it("clears timeout in finally block on successful resolution (line 165)", async () => {
      const clearTimeoutSpy = jest.spyOn(global, "clearTimeout");

      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 5 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      // Verify clearTimeout was called (the finally block executed)
      expect(clearTimeoutSpy).toHaveBeenCalled();
      clearTimeoutSpy.mockRestore();
    });

    it("skips clearTimeout when setTimeout returns undefined", async () => {
      const clearTimeoutSpy = jest.spyOn(global, "clearTimeout");
      const setTimeoutSpy = jest.spyOn(global, "setTimeout").mockImplementation(((
        handler: TimerHandler
      ) => {
        if (typeof handler === "function") {
          queueMicrotask(handler as () => void);
        }
        return undefined as unknown as NodeJS.Timeout;
      }) as unknown as typeof setTimeout);

      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 5 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(clearTimeoutSpy).not.toHaveBeenCalled();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    });

    it("returns 504 when BFF request times out", async () => {
      jest.useFakeTimers();
      mockedGetChannelStats.mockImplementation(async () => await new Promise(() => undefined));
      mockedGetViewerMessageStats.mockImplementation(
        async () => await new Promise(() => undefined)
      );
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockImplementation(
        async () => await new Promise(() => undefined)
      );

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      const pending = controller.getChannelDetailAll(req, res);
      await jest.advanceTimersByTimeAsync(10001);
      await pending;

      expect(mockedLogger.error).toHaveBeenCalledWith(
        "BFF",
        "BFF 查詢逾時（10000ms）：頻道 channel-1"
      );
      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith({ error: "Gateway Timeout", code: "GATEWAY_TIMEOUT" });
    });

    it("returns 500 when cache layer throws unexpected error", async () => {
      mockedCacheManager.getOrSetWithTags.mockRejectedValue(new Error("cache failed"));

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedLogger.error).toHaveBeenCalledWith(
        "BFF",
        "取得頻道詳細聚合資料失敗",
        expect.any(Error)
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal Server Error",
        code: "INTERNAL_ERROR",
      });
    });

    it("logs warning for slow BFF query", async () => {
      const nowSpy = jest.spyOn(Date, "now").mockReturnValueOnce(2000).mockReturnValueOnce(4001); // 超過 BFF_SLOW_QUERY_THRESHOLD_MS (2000ms)

      mockedGetChannelStats.mockResolvedValue(
        fake<Awaited<ReturnType<typeof getChannelStats>>>({
          dailyStats: [],
          timeRange: { startDate: "2026-01-01", endDate: "2026-01-31", days: 30 },
        })
      );
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 10 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });

      const req = makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
      });
      const res = makeRes();

      await controller.getChannelDetailAll(req, res);

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        "BFF",
        "BFF 查詢偏慢：頻道 channel-1 耗時 2001ms"
      );
      nowSpy.mockRestore();
    });
  });

  // BFF 逾時/主統計失敗以型別判斷，message 文案不決定流程
  describe("getChannelDetailAll typed errors (AET #70)", () => {
    const req = () =>
      makeReq({
        user: { viewerId: "viewer-1" } as AuthRequest["user"],
        params: { channelId: "channel-1" },
        query: { days: "30" },
      });

    it("主統計失敗回 503 SERVICE_UNAVAILABLE", async () => {
      mockedGetChannelStats.mockRejectedValue(new Error("db down"));
      mockedGetViewerMessageStats.mockResolvedValue({
        channelId: "channel-1",
        summary: { totalMessages: 0 },
      } as Awaited<ReturnType<typeof getViewerMessageStats>>);
      mockedGetChannelGameStatsAndViewerTrendsForRange.mockResolvedValue({
        gameStats: [],
        viewerTrends: [],
      });
      const res = makeRes();
      await controller.getChannelDetailAll(req(), res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: "Channel stats unavailable",
        code: "SERVICE_UNAVAILABLE",
      });
    });

    it("BffTimeoutError 回 504；同文案 plain Error 回 500", async () => {
      mockedCacheManager.getOrSetWithTags.mockRejectedValueOnce(new BffTimeoutError());
      const res1 = makeRes();
      await controller.getChannelDetailAll(req(), res1);
      expect(res1.status).toHaveBeenCalledWith(504);

      mockedCacheManager.getOrSetWithTags.mockRejectedValueOnce(new Error("BFF_TIMEOUT"));
      const res2 = makeRes();
      await controller.getChannelDetailAll(req(), res2);
      expect(res2.status).toHaveBeenCalledWith(500);
    });
  });
});
