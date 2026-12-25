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
    "/me/summary",
    "/me/time-series",
    "/me/heatmap",
    "/me/subscription-trend",
    "/me/game-stats",
    "/me/videos",
    "/me/clips",
  ])("%s responds with no-store and no private max-age", async (path) => {
    const res = await request(app).get(`/api/streamer${path}?range=30d`);
    expect(res.status).toBe(200);
    const cacheControl = res.headers["cache-control"];
    expect(cacheControl).toContain("no-store");
    expect(cacheControl).not.toMatch(/max-age=[1-9]/);
    expect(cacheControl).not.toContain("stale-while-revalidate");
  });
});
