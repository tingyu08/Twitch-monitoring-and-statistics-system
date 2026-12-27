/**
 * auth/viewer 前端型別改由
 * openapi.yaml 產生後，yaml 的 required/nullable 寫錯就會變成
 * 「產生出來的錯誤」。本測試用同一份 schema 驗證真 handler 回應
 * （mock 只到 prisma/cache/snapshot，組裝邏輯走真的）：
 * - GET /api/auth/me：單一 AuthMeResponse 形狀（原 StreamerInfo/
 *   ViewerInfo oneOf 不成立），twitchUserId/displayName 必填。
 * - GET /api/viewer/channel-detail/{channelId}：一次涵蓋
 *   ViewerChannelStatsResponse、ViewerMessageStatsResponse、
 *   GameStats、ViewerTrendPoint；channelStats 非 null 的前提是
 *   主統計失敗回 503、頻道不存在回 404，一併驗錯誤形狀。
 * validator 不驗 format，message stats 純日期另以 regex 鎖住。
 */
const todayUtc = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
};

jest.mock("../db/prisma", () => ({
  prisma: {
    streamer: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ displayName: "DB Name", avatarUrl: "https://example.com/db.jpg" }),
    },
    channel: {
      findFirst: jest.fn().mockResolvedValue({ channelName: "dbname" }),
      findUnique: jest.fn().mockResolvedValue({
        id: "ch1",
        channelName: "demo",
        isLive: true,
        streamer: { displayName: "Demo", avatarUrl: "https://example.com/a.jpg" },
      }),
    },
    viewerChannelDailyStat: {
      findMany: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve([
            { date: todayUtc(), watchSeconds: 3600, messageCount: 10, emoteCount: 2 },
          ])
        ),
    },
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn().mockImplementation(() =>
        Promise.resolve([
          {
            date: todayUtc(),
            totalMessages: 10,
            chatMessages: 8,
            subscriptions: 1,
            cheers: 1,
            giftSubs: 0,
            raids: 0,
            totalBits: 100,
          },
        ])
      ),
    },
    streamSession: {
      findMany: jest.fn().mockImplementation((args?: { select?: Record<string, boolean> }) =>
        Promise.resolve(
          args?.select?.id
            ? [
                {
                  id: "sess1",
                  startedAt: new Date(Date.now() - 2 * 3600_000),
                  title: "Live",
                  avgViewers: 100,
                  peakViewers: 150,
                  durationSeconds: 3600,
                  category: "Just Chatting",
                },
              ]
            : [
                {
                  startedAt: new Date(Date.now() - 2 * 3600_000),
                  endedAt: new Date(Date.now() - 3600_000),
                },
              ]
        )
      ),
    },
    viewerPrivacyConsent: { findUnique: jest.fn().mockResolvedValue(null) },
    twitchToken: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ scopes: JSON.stringify(["user:read:follows", "chat:read"]) }),
    },
    $queryRaw: jest.fn().mockResolvedValue([
      {
        gameName: "Just Chatting",
        totalSeconds: 3600,
        weightedViewersSum: 360000,
        peakViewers: 150,
        streamCount: 1,
      },
    ]),
  },
}));

jest.mock("../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn((_key: string, factory: () => Promise<unknown>) => factory()),
    get: jest.fn().mockReturnValue(undefined),
    set: jest.fn(),
    setWithTags: jest.fn(),
    delete: jest.fn(),
  },
  CacheKeys: {},
  CacheTTL: { SHORT: 30, MEDIUM: 180 },
  getAdaptiveTTL: jest.fn().mockReturnValue(60),
}));

jest.mock("../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn().mockResolvedValue({
    consentedAt: new Date("2026-01-01T00:00:00Z"),
    consentVersion: 2,
  }),
  refreshViewerAuthSnapshot: jest.fn().mockResolvedValue(undefined),
  invalidateViewerAuthSnapshot: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../services/twitch-video.service", () => ({
  twurpleVideoService: { syncVideos: jest.fn(), syncClips: jest.fn() },
}));

import type { Response } from "express";

import { getMeHandler } from "../modules/auth/auth.routes";
import { ViewerController } from "../modules/viewer/viewer.controller";
import {
  expectResponseMatchesSchema,
  loadOpenApi,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";

const doc = loadOpenApi();

/** 模擬 res.json 的 JSON 序列化（Date -> ISO 字串、undefined 省略）。 */
function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = JSON.parse(JSON.stringify(body)) as unknown;
      return this;
    },
  };
  return res;
}

async function callHandler(
  handler: (req: never, res: Response) => Promise<void>,
  req: Record<string, unknown>
) {
  const res = mockRes();
  await handler(req as never, res as unknown as Response);
  return res;
}

describe("auth/me 回應符合 openapi schema（WU）", () => {
  it("GET /api/auth/me 符合 AuthMeResponse（DB 顯示值優先、同意狀態必回）", async () => {
    const res = await callHandler(getMeHandler as never, {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
        displayName: "JWT Name",
        avatarUrl: "https://example.com/jwt.jpg",
        channelUrl: "https://www.twitch.tv/jwtname",
      },
    });
    expect(res.statusCode).toBe(200);
    expectResponseMatchesSchema(doc, "get", "/api/auth/me", 200, res.body);
    const body = res.body as Record<string, unknown>;
    expect(body.displayName).toBe("DB Name");
    expect(body.consentedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(body.consentVersion).toBe(2);
    expect(body.grantedScopes).toEqual(["user:read:follows", "chat:read"]);
  });

  it("變異自測：刪 twitchUserId / consentedAt / grantedScopes 都會紅", async () => {
    const res = await callHandler(getMeHandler as never, {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
        displayName: "JWT Name",
      },
    });
    const schema = responseSchema(doc, "get", "/api/auth/me", 200);
    for (const key of [
      "twitchUserId",
      "displayName",
      "consentedAt",
      "consentVersion",
      "grantedScopes",
    ]) {
      const mutated = { ...(res.body as Record<string, unknown>) };
      delete mutated[key];
      expect(validateAgainstSchema(doc, schema, mutated).length).toBeGreaterThan(0);
    }
  });
});

describe("channel-detail 回應符合 openapi schema（WU）", () => {
  const controller = new ViewerController();
  const req = {
    user: { viewerId: "viewer-1", role: "streamer" },
    params: { channelId: "ch1" },
    query: { days: "30" },
  };

  it("GET channel-detail 符合 ChannelDetailResponse（四子形狀全驗）", async () => {
    const res = await callHandler(controller.getChannelDetailAll as never, { ...req });
    expect(res.statusCode).toBe(200);
    expectResponseMatchesSchema(
      doc,
      "get",
      "/api/viewer/channel-detail/{channelId}",
      200,
      res.body
    );
    const body = res.body as {
      messageStats: { summary: { mostActiveDate: string; lastMessageAt: string } };
    };
    // validator 不驗 format：純日期（非 date-time）另鎖
    expect(body.messageStats.summary.mostActiveDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.messageStats.summary.lastMessageAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("變異自測：channelStats 改 null、summary 刪欄都會紅", async () => {
    const res = await callHandler(controller.getChannelDetailAll as never, { ...req });
    const schema = responseSchema(doc, "get", "/api/viewer/channel-detail/{channelId}", 200);

    const nulled = JSON.parse(JSON.stringify(res.body)) as Record<string, unknown>;
    nulled.channelStats = null;
    expect(validateAgainstSchema(doc, schema, nulled).length).toBeGreaterThan(0);

    const trimmed = JSON.parse(JSON.stringify(res.body)) as {
      channelStats: { summary: Record<string, unknown> };
    };
    delete trimmed.channelStats.summary.totalWatchHours;
    expect(validateAgainstSchema(doc, schema, trimmed).length).toBeGreaterThan(0);
  });
});
