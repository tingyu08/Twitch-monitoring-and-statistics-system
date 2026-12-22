/**
 * Tests for the /me/sync-subscriptions limiter (Round 3 review, stage P, L5).
 *
 * The limiter is the real express-rate-limit (Redis is absent in tests, so
 * it falls back to the in-memory store); only the sub-routers, controllers
 * and auth middleware are mocked.
 */
import express from "express";
import request from "supertest";
import type { Express, NextFunction, Request, Response } from "express";

jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: jest.fn(
    () => (req: Request, _res: Response, next: NextFunction) => {
      // 測試用：x-test-streamer-id header 可切換 streamerId，驗證按人計數。
      const streamerId =
        (req.headers["x-test-streamer-id"] as string | undefined) || "streamer-1";
      (req as unknown as { user: unknown }).user = {
        streamerId,
        twitchUserId: "t1",
        role: "streamer",
      };
      next();
    }
  ),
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
  getSubscriptionTrendHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({})
  ),
  syncSubscriptionsHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({ message: "Subscription data synced successfully" })
  ),
}));

jest.mock("../streamer-stats.controller", () => ({
  getGameStatsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getVideosHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getClipsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicVideosHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicClipsHandler: jest.fn((_req: Request, res: Response) => res.status(200).json({})),
  getPublicGameStatsHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({})
  ),
  getPublicViewerTrendsHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({})
  ),
  getPublicStreamHourlyHandler: jest.fn((_req: Request, res: Response) =>
    res.status(200).json({})
  ),
}));

// 第 6 輪審查 DA：cache-control middleware 不 mock，下方直接驗證 /me/* 的實際 header。

import type { streamerRoutes as StreamerRoutes } from "../streamer.routes";
import { RATE_LIMITS } from "../../../config/revenue.config";

describe("streamer.routes /me/sync-subscriptions limiter (L5)", () => {
  let app: Express;

  // syncSubscriptionsLimiter is created once at module load in streamer.routes.ts and
  // (without Redis) uses express-rate-limit's in-memory store, so its counters would
  // leak between tests. Reload the routes module in an isolated registry for each test
  // so every test gets a fresh limiter and an empty store.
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

  it("allows RATE_LIMITS.SYNC.max requests per window and rejects the next with 429", async () => {
    expect(RATE_LIMITS.SYNC.max).toBe(3);

    for (let i = 0; i < RATE_LIMITS.SYNC.max; i++) {
      const res = await request(app).post("/api/streamer/me/sync-subscriptions");
      expect(res.status).toBe(200);
    }

    const limited = await request(app).post("/api/streamer/me/sync-subscriptions");
    expect(limited.status).toBe(429);
  });

  it("counts each streamer separately", async () => {
    for (let i = 0; i < RATE_LIMITS.SYNC.max; i++) {
      const res = await request(app)
        .post("/api/streamer/me/sync-subscriptions")
        .set("x-test-streamer-id", "streamer-1");
      expect(res.status).toBe(200);
    }
    const limited = await request(app)
      .post("/api/streamer/me/sync-subscriptions")
      .set("x-test-streamer-id", "streamer-1");
    expect(limited.status).toBe(429);

    // 另一位 streamer 的計數是獨立的，不受影響。
    const other = await request(app)
      .post("/api/streamer/me/sync-subscriptions")
      .set("x-test-streamer-id", "streamer-2");
    expect(other.status).toBe(200);
  });
});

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
  ])(
    "%s responds with no-store and no private max-age",
    async (path) => {
      const res = await request(app).get(`/api/streamer${path}?range=30d`);
      expect(res.status).toBe(200);
      const cacheControl = res.headers["cache-control"];
      expect(cacheControl).toContain("no-store");
      expect(cacheControl).not.toMatch(/max-age=[1-9]/);
      expect(cacheControl).not.toContain("stale-while-revalidate");
    }
  );
});
