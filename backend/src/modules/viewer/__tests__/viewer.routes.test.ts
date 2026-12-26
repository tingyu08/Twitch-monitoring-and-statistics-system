import request from "supertest";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { viewerApiRoutes } from "../viewer.routes";
import { getChannelStats, getFollowedChannels } from "../viewer.service";
import type { UserRole } from "../../../utils/jwt.utils";

// Mock service
jest.mock("../viewer.service", () => ({
  getFollowedChannels: jest.fn(),
  getChannelStats: jest.fn(),
  seedChannelStats: jest.fn(),
}));

// 頻道統計 handler 會讀隱私開關遮罩；本檔只測路由，開關固定全開
jest.mock("../../../services/privacy-consent.service", () => {
  const actual = jest.requireActual("../../../services/privacy-consent.service");
  return {
    ...actual,
    privacyConsentService: {
      getCollectSettings: jest.fn().mockResolvedValue({ ...actual.DEFAULT_COLLECT_SETTINGS }),
    },
  };
});

// Mock middleware (Auth)
jest.mock("../../auth/auth.middleware", () => ({
  requireAuth:
    (_roles?: UserRole[]) =>
    (
      req: Request & { user?: { viewerId: string; role: "viewer" } },
      _res: Response,
      next: NextFunction
    ) => {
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

    it("live=true 傳 liveOnly 給 service", async () => {
      (getFollowedChannels as jest.Mock).mockResolvedValue([]);

      const res = await request(app).get("/api/viewer/channels?live=true");

      expect(res.status).toBe(200);
      expect(getFollowedChannels).toHaveBeenCalledWith("viewer_test_1", { liveOnly: true });
    });

    it("live 非法值與未知參數回 400，不進 service", async () => {
      (getFollowedChannels as jest.Mock).mockResolvedValue([]);

      expect((await request(app).get("/api/viewer/channels?live=banana")).status).toBe(400);
      expect((await request(app).get("/api/viewer/channels?limit=10")).status).toBe(400);
      expect(getFollowedChannels).not.toHaveBeenCalled();
    });

    it("should handle empty list", async () => {
      // Mock empty return - 控制器直接返回空陣列，沒有自動種子資料邏輯
      (getFollowedChannels as jest.Mock).mockResolvedValue([]);

      const res = await request(app).get("/api/viewer/channels");

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(0);
    });
  });

  // /channels 有專屬 limiter（每分鐘 20 次），超額回 429 並帶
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
      // 限流 body 統一帶 RATE_LIMITED code
      expect(limited.body.code).toBe("RATE_LIMITED");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      expect(Number(limited.headers["retry-after"])).toBeLessThanOrEqual(60);
      expect(getFollowedChannels).toHaveBeenCalledTimes(20);
    });
  });

  // :channelId 格式不合格一律 400，不進 controller / service / 快取。
  describe(":channelId param validation", () => {
    const badId = encodeURIComponent("bad id!");
    const longId = "a".repeat(65);
    const cases: Array<["get" | "delete", (id: string) => string]> = [
      ["get", (id) => `/api/viewer/stats/${id}`],
      ["get", (id) => `/api/viewer/channel-detail/${id}`],
      ["get", (id) => `/api/viewer/viewer_test_1/channels/${id}/message-stats`],
      ["get", (id) => `/api/viewer/viewer_test_1/channels/${id}/lifetime-stats`],
      ["get", (id) => `/api/viewer/dashboard-layout/${id}`],
      ["delete", (id) => `/api/viewer/dashboard-layout/${id}`],
      ["delete", (id) => `/api/viewer/privacy/messages/${id}`],
    ];

    it.each(cases)("%s %p rejects malformed channelId with 400", async (method, path) => {
      for (const id of [badId, longId]) {
        const res = await request(app)[method](path(id));
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Invalid channelId", code: "BAD_REQUEST" });
      }
      expect(getChannelStats).not.toHaveBeenCalled();
    });

    it("lets valid ids through and returns 404 when the channel does not exist", async () => {
      (getChannelStats as jest.Mock).mockResolvedValue({ dailyStats: [], channel: null });

      const res = await request(app).get("/api/viewer/stats/123456789");

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" });
      expect(getChannelStats).toHaveBeenCalledWith(
        "viewer_test_1",
        "123456789",
        30,
        undefined,
        undefined
      );
    });

    it("returns 200 for a valid uuid channelId that exists", async () => {
      const payload = { dailyStats: [], channel: { id: "c" } };
      (getChannelStats as jest.Mock).mockResolvedValue(payload);

      const res = await request(app).get("/api/viewer/stats/7f3c2a10-1b2c-4d5e-8f90-123456789abc");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...payload, hiddenSections: [] });
    });

    // 清全部訊息不接受任何參數，誤用一律 400 不進 controller
    it.each([
      [
        "query channelId",
        () =>
          request(app).delete(
            "/api/viewer/privacy/messages?channelId=7f3c2a10-1b2c-4d5e-8f90-123456789abc"
          ),
      ],
      [
        "body channelId",
        () =>
          request(app)
            .delete("/api/viewer/privacy/messages")
            .send({ channelId: "7f3c2a10-1b2c-4d5e-8f90-123456789abc" }),
      ],
      [
        "trailing slash (empty channelId)",
        () => request(app).delete("/api/viewer/privacy/messages/"),
      ],
      [
        "non-JSON body",
        () =>
          request(app)
            .delete("/api/viewer/privacy/messages")
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send("channelId=7f3c2a10-1b2c-4d5e-8f90-123456789abc"),
      ],
    ])("clear-all messages rejects %s", async (_label, call) => {
      const res = await call();
      expect([400, 415]).toContain(res.status);
    });

    it("keeps the existing uuid schema on privacy/messages for pattern-valid non-uuid ids", async () => {
      const res = await request(app).delete("/api/viewer/privacy/messages/123456789");

      expect(res.status).toBe(400);
      expect(res.body.error).not.toBe("Invalid channelId");
    });
  });
});
