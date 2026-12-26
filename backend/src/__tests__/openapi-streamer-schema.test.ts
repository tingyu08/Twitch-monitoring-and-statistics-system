/**
 * 前端型別改由 openapi.yaml
 * 產生後，yaml 寫錯就會變成「產生出來的錯誤」。本測試用同一份
 * schema 驗證 streamer videos/clips（/me 與公開）真 handler 回應
 * （mock 只到 prisma，select 挑欄位的 pickSelected：後端
 * select 刪/改欄位時回應形狀跟著變、合約斷言會紅），並鎖住
 * validator 兩個洞（additionalProperties-only 物件不驗、
 * nullable+allOf 遇 null 誤報）與 creatorName 固定 null。
 */
jest.mock("../db/prisma", () => {
  const pickSelected = (
    row: Record<string, unknown>,
    args?: { select?: Record<string, boolean> }
  ) =>
    args?.select ? Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]])) : row;
  const videoRow = {
    id: "v1",
    twitchVideoId: "tv1",
    title: "Video 1",
    description: null,
    url: "https://twitch.tv/v/1",
    thumbnailUrl: null,
    viewCount: 100,
    duration: "1h0m0s",
    language: "zh",
    type: "archive",
    createdAt: new Date("2026-03-01T00:00:00Z"),
    publishedAt: new Date("2026-03-01T00:00:00Z"),
  };
  const clipRow = {
    id: "c1",
    twitchClipId: "tc1",
    creatorName: "creator",
    title: "Clip 1",
    url: "https://clips.twitch.tv/1",
    embedUrl: "https://clips.twitch.tv/embed?clip=tc1",
    thumbnailUrl: null,
    viewCount: 50,
    duration: 30,
    createdAt: new Date("2026-03-01T00:00:00Z"),
  };
  return {
    prisma: {
      video: {
        findMany: jest
          .fn()
          .mockImplementation((args?: { select?: Record<string, boolean> }) =>
            Promise.resolve([pickSelected(videoRow, args)])
          ),
        count: jest.fn().mockResolvedValue(1),
      },
      clip: {
        findMany: jest
          .fn()
          .mockImplementation((args?: { select?: Record<string, boolean> }) =>
            Promise.resolve([pickSelected(clipRow, args)])
          ),
        count: jest.fn().mockResolvedValue(1),
      },
      viewerChannelVideo: {
        findMany: jest
          .fn()
          .mockImplementation((args?: { select?: Record<string, boolean> }) =>
            Promise.resolve([pickSelected(videoRow, args)])
          ),
      },
      viewerChannelClip: {
        findMany: jest
          .fn()
          .mockImplementation((args?: { select?: Record<string, boolean> }) =>
            Promise.resolve([pickSelected(clipRow, args)])
          ),
      },
      channel: {
        findUnique: jest.fn().mockResolvedValue({ id: "ch1" }),
        findFirst: jest.fn().mockResolvedValue({ id: "ch1" }),
      },
      // heatmap：聚合表 miss -> SQL cells -> 落盤
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ dayOfWeek: 1, hour: 10, totalHours: 2 }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      streamer: { findUnique: jest.fn().mockResolvedValue(null) },
    },
  };
});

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

jest.mock("../services/twitch-video.service", () => ({
  twurpleVideoService: { syncVideos: jest.fn(), syncClips: jest.fn() },
}));

import type { PartialWithUndefined } from "../utils/omit-undefined";
import type { Request, Response } from "express";

import {
  getClipsHandler,
  getPublicClipsHandler,
  getPublicVideosHandler,
  getVideosHandler,
} from "../modules/streamer/streamer-stats.controller";
import {
  getHeatmapHandler,
  getSummaryHandler,
  getTimeSeriesHandler,
} from "../modules/streamer/streamer.controller";
import { prisma } from "../db/prisma";
import type { AuthRequest } from "../modules/auth/auth.middleware";
import {
  expectResponseMatchesSchema,
  loadOpenApi,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";

const doc = loadOpenApi();

/** 模擬 res.json 的 JSON 序列化（Date -> ISO 字串）。 */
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
  expect(res.statusCode).toBe(200);
  return res.body as Record<string, unknown>;
}

describe("streamer videos/clips 回應符合 openapi schema（WQ）", () => {
  it("GET /api/streamer/me/videos 符合 VideoResponse（含 id/description/language）", async () => {
    const body = await callHandler(
      getVideosHandler as never,
      {
        user: {
          streamerId: "streamer-1",
          twitchUserId: "twitch-1",
          displayName: "Streamer",
          role: "streamer",
          tokenType: "access",
        },
        query: {},
      } satisfies PartialWithUndefined<AuthRequest> as Record<string, unknown>
    );
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/videos", 200, body);
  });

  it("GET /api/streamer/me/clips 符合 ClipResponse（無 gameId）", async () => {
    const body = await callHandler(getClipsHandler as never, {
      user: { streamerId: "streamer-1" },
      query: {},
    });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/clips", 200, body);
    expect(body.data).toEqual([expect.not.objectContaining({ gameId: expect.anything() })]);
  });

  it("GET /api/streamer/{streamerId}/videos 符合 PublicVideoResponse（精簡表）", async () => {
    const body = await callHandler(
      getPublicVideosHandler as never,
      {
        params: { streamerId: "ch1" },
        query: {},
      } satisfies Partial<Request> as Record<string, unknown>
    );
    expectResponseMatchesSchema(doc, "get", "/api/streamer/{streamerId}/videos", 200, body);
  });

  it("GET /api/streamer/{streamerId}/clips 符合 PublicClipResponse（creatorName 固定 null）", async () => {
    const body = await callHandler(getPublicClipsHandler as never, {
      params: { streamerId: "ch1" },
      query: {},
    });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/{streamerId}/clips", 200, body);
    expect((body.data as Array<Record<string, unknown>>)[0]!.creatorName).toBeNull();
  });

  it("變異自測：公開 clip creatorName 改回字串、欄位改名都會紅", async () => {
    const body = await callHandler(getPublicClipsHandler as never, {
      params: { streamerId: "ch1" },
      query: {},
    });
    const schema = responseSchema(doc, "get", "/api/streamer/{streamerId}/clips", 200);
    const leaked = JSON.parse(JSON.stringify(body)) as {
      data: Array<Record<string, unknown>>;
    };
    leaked.data[0]!.creatorName = "creator";
    expect(validateAgainstSchema(doc, schema, leaked).length).toBeGreaterThan(0);

    const renamed = JSON.parse(JSON.stringify(body)) as {
      data: Array<Record<string, unknown>>;
    };
    renamed.data[0]!.headline = renamed.data[0]!.title;
    delete renamed.data[0]!.title;
    expect(validateAgainstSchema(doc, schema, renamed).length).toBeGreaterThan(0);
  });
});

describe("streamer heatmap 回應符合 openapi schema（ABN/ABY）", () => {
  it("GET /api/streamer/me/heatmap 符合 HeatmapResponse（無 maxValue/minValue/isEstimated）", async () => {
    const body = await callHandler(getHeatmapHandler as never, {
      user: { streamerId: "streamer-1" },
      query: { range: "30d" },
    });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/heatmap", 200, body);
    expect(body).not.toHaveProperty("maxValue");
    expect(body).not.toHaveProperty("minValue");
    expect(body).not.toHaveProperty("isEstimated");
    expect(body.data).toContainEqual({ dayOfWeek: 1, hour: 10, value: 2 });
  });

  // timeSeries isEstimated 同為恆 false 死欄位一併移除，補合約案
  // （此前 time-series 無 200 回應合約測試）。
  it("GET /api/streamer/me/time-series 符合 TimeSeriesResponse（無 isEstimated）", async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      {
        bucketDate: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`),
        totalSeconds: 3600,
        sessionCount: 1,
      },
    ]);
    const body = await callHandler(getTimeSeriesHandler as never, {
      user: { streamerId: "streamer-1" },
      query: { range: "7d", granularity: "day" },
    });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/time-series", 200, body);
    expect(body).not.toHaveProperty("isEstimated");
    expect(body.data).toContainEqual(expect.objectContaining({ totalHours: 1, sessionCount: 1 }));
  });

  // summary isEstimated 後端改必填，與 yaml required 對齊，補
  // 合約案（此前 summary 無 200 回應合約測試）。mockReset 清掉
  // heatmap 案的 Once 佇列殘留，-t 單跑也不受順序影響。
  it("GET /api/streamer/me/summary 符合 StreamerSummary（isEstimated 必填）", async () => {
    (prisma.$queryRaw as jest.Mock)
      .mockReset()
      .mockResolvedValue([{ totalSeconds: 3600, sessionCount: BigInt(1) }]);
    const body = await callHandler(getSummaryHandler as never, {
      user: { streamerId: "streamer-1" },
      query: { range: "30d" },
    });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/summary", 200, body);
    expect(body).toEqual({
      range: "30d",
      totalStreamHours: 1,
      totalStreamSessions: 1,
      avgStreamDurationMinutes: 60,
      isEstimated: false,
    });
    // 反向鎖 yaml required：刪掉 isEstimated 必須被 validator 抓到
    //（只拿掉 required 而欄位仍在 properties 時正向案不會紅）。
    const trimmed = { ...body };
    delete trimmed.isEstimated;
    const schema = responseSchema(doc, "get", "/api/streamer/me/summary", 200);
    expect(validateAgainstSchema(doc, schema, trimmed)).toEqual([
      expect.stringContaining("isEstimated"),
    ]);
  });
});

describe("openapi validator 洞修復（WQ）", () => {
  it("只有 additionalProperties 的物件也驗值型別", () => {
    const schema = {
      type: "object",
      additionalProperties: { type: "boolean" },
    } as Parameters<typeof validateAgainstSchema>[1];
    expect(validateAgainstSchema(doc, schema, { collectChatMessages: true })).toEqual([]);
    expect(validateAgainstSchema(doc, schema, { consentVersion: "v1.0" }).length).toBeGreaterThan(
      0
    );
  });

  it("additionalProperties: false 且無 properties 時任何欄位都紅", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
    } as unknown as Parameters<typeof validateAgainstSchema>[1];
    expect(validateAgainstSchema(doc, schema, {})).toEqual([]);
    expect(validateAgainstSchema(doc, schema, { extra: 1 }).length).toBeGreaterThan(0);
  });

  it("nullable + allOf 遇 null 不誤報、非 null 仍驗子 schema", () => {
    const schema = {
      nullable: true,
      allOf: [{ $ref: "#/components/schemas/GameStats" }],
    } as Parameters<typeof validateAgainstSchema>[1];
    expect(validateAgainstSchema(doc, schema, null)).toEqual([]);
    expect(validateAgainstSchema(doc, schema, { gameName: "x" }).length).toBeGreaterThan(0);
  });
});
