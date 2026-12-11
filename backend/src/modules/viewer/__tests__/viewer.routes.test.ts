import request from "supertest";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { viewerApiRoutes } from "../viewer.routes";
import { getFollowedChannels } from "../viewer.service";
import type { UserRole } from "../../auth/jwt.utils";

// Mock service
jest.mock("../viewer.service", () => ({
  getFollowedChannels: jest.fn(),
  seedChannelStats: jest.fn(),
}));

// Mock middleware (Auth)
jest.mock("../../auth/auth.middleware", () => ({
  requireAuth:
    (_roles?: UserRole[]) =>
    (req: Request & { user?: { viewerId: string; role: "viewer" } }, _res: Response, next: NextFunction) => {
      req.user = { viewerId: "viewer_test_1", role: "viewer" };
      next();
    },
}));

const app = express();
app.use(express.json());
app.use("/api/viewer", viewerApiRoutes);

describe("Viewer Routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("GET /channels", () => {
    it("should return list of followed channels", async () => {
      const mockChannels = [
        {
          id: "ch_1",
          channelName: "shroud",
          displayName: "Shroud",
          avatarUrl: "http://example.com/live.jpg",
          isLive: true,
          totalWatchMinutes: 120,
          messageCount: 5,
        },
      ];
      (getFollowedChannels as jest.Mock).mockResolvedValue(mockChannels);

      const res = await request(app).get("/api/viewer/channels");
      if (res.status !== 200) console.log("ERROR:", res.status, res.text);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].channelName).toBe("shroud");
      // Check if hotfix logic (ui-avatars) was applied or not?
      // Since we mock getFollowedChannels, the controller logic runs.
      // Controller has a Hotfix mapping to ui-avatars.
      // Tests should reflect that if the logic is in controller.
    });

    it("should handle empty list", async () => {
      // Mock empty return - 控制器直接返回空陣列，沒有自動種子資料邏輯
      (getFollowedChannels as jest.Mock).mockResolvedValue([]);

      const res = await request(app).get("/api/viewer/channels");

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(0);
    });
  });

  // 第 6 輪審查 CH N1：/channels 有專屬 limiter（每分鐘 20 次），超額回 429 並帶
  // Retry-After，讓前端暫停輪詢退避。
  describe("GET /channels dedicated rate limit", () => {
    it("returns 429 with Retry-After once the per-minute budget is used up", async () => {
      (getFollowedChannels as jest.Mock).mockResolvedValue([]);
      // 獨立 IP（trust proxy + X-Forwarded-For）避免與上面的測試共用計數
      const limitedApp = express();
      limitedApp.set("trust proxy", 1);
      limitedApp.use("/api/viewer", viewerApiRoutes);
      const call = () =>
        request(limitedApp).get("/api/viewer/channels").set("X-Forwarded-For", "203.0.113.77");

      for (let i = 0; i < 20; i += 1) {
        expect((await call()).status).toBe(200);
      }
      const limited = await call();
      expect(limited.status).toBe(429);
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      expect(Number(limited.headers["retry-after"])).toBeLessThanOrEqual(60);
      expect(getFollowedChannels).toHaveBeenCalledTimes(20);
    });
  });
});
