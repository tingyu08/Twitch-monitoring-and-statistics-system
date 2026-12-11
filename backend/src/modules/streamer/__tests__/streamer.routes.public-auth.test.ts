/**
 * 第 6 輪審查 CG N4：streamer-settings router 原本 router.use(requireAuth())
 * 掛在 streamer router 的 "/"，連公開的 /:streamerId/* 端點也要登入。
 * 這裡用真的 streamer.routes + streamer-settings.routes（controller mock），
 * requireAuth mock 成「沒有 x-test-auth header 就 401」。
 */
import express from "express";
import request from "supertest";
import type { Express, NextFunction, Request, Response } from "express";

jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: jest.fn(() => (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers["x-test-auth"]) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    (req as unknown as { user: unknown }).user = {
      streamerId: "streamer-1",
      twitchUserId: "t1",
      role: "streamer",
    };
    next();
  }),
}));

jest.mock("../streamer-settings.controller", () => {
  const ok =
    (route: string) =>
    (_req: Request, res: Response): void => {
      res.status(200).json({ route });
    };
  return {
    streamerSettingsController: {
      getSettings: jest.fn(ok("getSettings")),
      updateSettings: jest.fn(ok("updateSettings")),
      searchGames: jest.fn(ok("searchGames")),
      listTemplates: jest.fn(ok("listTemplates")),
      createTemplate: jest.fn(ok("createTemplate")),
      updateTemplate: jest.fn(ok("updateTemplate")),
      deleteTemplate: jest.fn(ok("deleteTemplate")),
    },
  };
});

jest.mock("../revenue.routes", () => ({
  __esModule: true,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  default: require("express").Router(),
}));

jest.mock("../streamer.controller", () => {
  const ok =
    (route: string) =>
    (_req: Request, res: Response): void => {
      res.status(200).json({ route });
    };
  return {
    getSummaryHandler: jest.fn(ok("meSummary")),
    getStreamerSummaryByIdHandler: jest.fn(ok("summaryById")),
    getTimeSeriesHandler: jest.fn(ok("meTimeSeries")),
    getHeatmapHandler: jest.fn(ok("meHeatmap")),
    getSubscriptionTrendHandler: jest.fn(ok("meSubscriptionTrend")),
    syncSubscriptionsHandler: jest.fn(ok("meSync")),
  };
});

jest.mock("../streamer-stats.controller", () => {
  const ok =
    (route: string) =>
    (_req: Request, res: Response): void => {
      res.status(200).json({ route });
    };
  return {
    getGameStatsHandler: jest.fn(ok("meGameStats")),
    getVideosHandler: jest.fn(ok("meVideos")),
    getClipsHandler: jest.fn(ok("meClips")),
    getPublicVideosHandler: jest.fn(ok("publicVideos")),
    getPublicClipsHandler: jest.fn(ok("publicClips")),
    getPublicGameStatsHandler: jest.fn(ok("publicGameStats")),
    getPublicViewerTrendsHandler: jest.fn(ok("publicViewerTrends")),
    getPublicStreamHourlyHandler: jest.fn(ok("publicStreamHourly")),
  };
});

jest.mock("../../../middlewares/cache-control.middleware", () => ({
  staticDataCache: (_req: Request, _res: Response, next: NextFunction) => next(),
  dynamicCache: (_req: Request, _res: Response, next: NextFunction) => next(),
  privateDataCache: (_req: Request, _res: Response, next: NextFunction) => next(),
  privateStaticCache: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import { streamerRoutes } from "../streamer.routes";

describe("streamer.routes public vs authenticated endpoints (Round 6 CG N4)", () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use("/api/streamer", streamerRoutes);
  });

  it.each([
    ["/api/streamer/s1/videos", "publicVideos"],
    ["/api/streamer/s1/clips", "publicClips"],
    ["/api/streamer/s1/game-stats", "publicGameStats"],
    ["/api/streamer/s1/viewer-trends", "publicViewerTrends"],
    ["/api/streamer/s1/stream-hourly", "publicStreamHourly"],
  ])("serves public %s without login", async (path, route) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ route });
  });

  it.each([
    ["get", "/api/streamer/settings"],
    ["post", "/api/streamer/settings"],
    ["get", "/api/streamer/games/search"],
    ["get", "/api/streamer/templates"],
    ["post", "/api/streamer/templates"],
    ["put", "/api/streamer/templates/t1"],
    ["delete", "/api/streamer/templates/t1"],
    ["get", "/api/streamer/me/summary"],
    ["get", "/api/streamer/me/videos"],
  ] as const)("still requires login for %s %s", async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
  });

  it("serves settings and templates when logged in", async () => {
    const settings = await request(app).get("/api/streamer/settings").set("x-test-auth", "1");
    expect(settings.status).toBe(200);
    expect(settings.body).toEqual({ route: "getSettings" });

    const templates = await request(app).get("/api/streamer/templates").set("x-test-auth", "1");
    expect(templates.status).toBe(200);
    expect(templates.body).toEqual({ route: "listTemplates" });
  });

  // 第 6 輪審查 CH N2：公開路由的 channelId 格式不合就 400，不進 controller / 快取
  it.each([
    ["/api/streamer/has%20space/game-stats"],
    [`/api/streamer/${"a".repeat(65)}/viewer-trends`],
    ["/api/streamer/chan:nested/stream-hourly?date=2026-01-01"],
    ["/api/streamer/a.b/videos"],
    ["/api/streamer/%E4%B8%AD/clips"],
  ])("rejects malformed channelId on %s", async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid channelId" });
  });

  it("accepts uuid and numeric Twitch ids as channelId", async () => {
    const uuid = await request(app).get(
      "/api/streamer/3f2b8c1e-9a7d-4e21-b5c3-0d6f8a1e2b4c/game-stats"
    );
    expect(uuid.status).toBe(200);
    const numeric = await request(app).get("/api/streamer/123456789/viewer-trends");
    expect(numeric.status).toBe(200);
  });

  it("keeps /me/* ahead of the public /:streamerId/* routes", async () => {
    const res = await request(app).get("/api/streamer/me/videos").set("x-test-auth", "1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ route: "meVideos" });
  });
});
