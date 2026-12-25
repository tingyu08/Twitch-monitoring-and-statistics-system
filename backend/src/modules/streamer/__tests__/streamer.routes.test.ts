/**
 * streamer.routes 路由層測試：sub-routers、controllers 與 auth middleware
 * 都 mock，只驗路由接線本身（目前是 /me/* 私人統計的 Cache-Control）。
 */
import express from "express";
import request from "supertest";
import type { Express, NextFunction, Request, Response } from "express";

jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: jest.fn(() => (req: Request, _res: Response, next: NextFunction) => {
    // 測試用：x-test-streamer-id header 可切換 streamerId，驗證按人計數。
    const streamerId = (req.headers["x-test-streamer-id"] as string | undefined) || "streamer-1";
    (req as unknown as { user: unknown }).user = {
      streamerId,
      twitchUserId: "t1",
      role: "streamer",
    };
    next();
  }),
}));

jest.mock("../streamer-settings.routes", () => ({
  __esModule: true,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  default: require("express").Router(),
}));

jest.mock("../revenue.routes", () => ({
  __esModule: true,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  default: require("express").Router(),
}));

jest.mock("../streamer.controller", () => ({
  getSummaryHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getStreamerSummaryByIdHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({})
  ),
  getTimeSeriesHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getHeatmapHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getSubscriptionTrendHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
}));

jest.mock("../streamer-stats.controller", () => ({
  getGameStatsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getVideosHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getClipsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicVideosHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicClipsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicGameStatsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicViewerTrendsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicStreamHourlyHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
}));

// 第 6 輪審查 DA：cache-control middleware 不 mock，下方直接驗證 /me/* 的實際 header。

import type { streamerRoutes as StreamerRoutes } from "../streamer.routes";

// 第 6 輪審查 DA：實況主私人統計不可進瀏覽器快取（同一台電腦換帳號會讀到上一位的回應）
describe("streamer.routes /me/* private stats Cache-Control (DA)", () => {
  let app: Express;

  beforeEach(() => {
    let streamerRoutes!: typeof StreamerRoutes;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ streamerRoutes } = require("../streamer.routes"));
    });
    app = express();
    app.use("/api/streamer", streamerRoutes);
  });

  // PM：PL 補的四支私人端點一併納入 noCache 防回歸
  it.each([
    "/me/summary?range=30d",
    "/me/time-series?range=30d&granularity=day",
    "/me/heatmap?range=30d",
    "/me/subscription-trend?range=30d",
    "/me/game-stats?range=30d",
    "/me/videos?page=1&limit=20",
    "/me/clips?page=1&limit=20",
  ])("%s responds with no-store and no private max-age", async (path) => {
    const res = await request(app).get(`/api/streamer${path}`);
    expect(res.status).toBe(200);
    const cacheControl = res.headers["cache-control"];
    expect(cacheControl).toContain("no-store");
    expect(cacheControl).not.toMatch(/max-age=[1-9]/);
    expect(cacheControl).not.toContain("stale-while-revalidate");
  });
});

// 第 6 輪審查 ZK：誤拼 query 參數不再靜默用預設範圍/頁面，直接 400
describe("streamer.routes strict query (ZK)", () => {
  let app: Express;
  beforeEach(() => {
    let streamerRoutes!: typeof StreamerRoutes;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ streamerRoutes } = require("../streamer.routes"));
    });
    app = express();
    app.use(express.json());
    app.use("/api/streamer", streamerRoutes);
  });

  it.each([
    "/me/summary?rang=7d",
    "/me/time-series?range=7d&granularit=week",
    "/me/videos?limt=5",
    "/me/clips?page=1&range=30d",
    "/me/summary?range=7d&range=30d",
    "/chan1/game-stats?rang=7d",
    "/chan1/viewer-trends?rang=7d",
    "/chan1/stream-hourly?sessionid=x&date=2026-01-01",
  ])("GET %s rejects unknown/repeated query keys with 400", async (path) => {
    const res = await request(app).get(`/api/streamer${path}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
  });

  it("public videos/clips still accept frontend page/limit (exempt)", async () => {
    const videos = await request(app).get("/api/streamer/chan1/videos?page=1&limit=6");
    const clips = await request(app).get("/api/streamer/chan1/clips?page=1&limit=6");
    expect(videos.status).toBe(200);
    expect(clips.status).toBe(200);
  });
});
