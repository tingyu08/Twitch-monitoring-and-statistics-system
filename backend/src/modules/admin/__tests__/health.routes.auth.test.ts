/**
 * health.routes.ts 接線測試（第 2 輪審查 L1）
 *
 * 用真的 requireAuth / requireAdmin + cookie-parser，驗證 /detailed、
 * /listeners、/distributed 的 401/403/200；既有功能測試見 health.routes.test.ts
 *（那邊把 auth middleware mock 成直接放行）。
 *
 * 注意：token 不帶 viewerId，requireAuth 的 tokenVersion 檢查分支不會執行，
 * 所以 cache-manager mock 不需要 getOrSetWithTags。
 */

jest.mock("../../../services/chat-listener-manager", () => ({
  chatListenerManager: {
    getHealthStatus: jest.fn().mockReturnValue({ status: "healthy" }),
    getStats: jest.fn().mockReturnValue({ activeListeners: 2, totalMessages: 100 }),
    getChannels: jest.fn().mockReturnValue([
      {
        channelName: "testchan",
        isLive: true,
        priority: 1,
        lastActivity: new Date().toISOString(),
      },
    ]),
  },
}));

jest.mock("../../../services/twitch-chat.service", () => ({
  twurpleChatService: {
    getStatus: jest.fn().mockReturnValue({ connected: true, channelCount: 3 }),
    isUnavailable: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn().mockResolvedValue([{ "1": 1 }]),
  },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getStats: jest.fn().mockReturnValue({ hits: 10, misses: 2, size: 12 }),
  },
}));

jest.mock("../../../services/distributed-coordinator", () => ({
  distributedCoordinator: {
    getAllInstances: jest.fn().mockResolvedValue([]),
    getChannelLocks: jest.fn().mockResolvedValue([]),
    getInstanceId: jest.fn().mockReturnValue("inst-1"),
    getAcquiredChannels: jest.fn().mockReturnValue(["chan1"]),
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";
import { healthRoutes } from "../health.routes";
import { signAccessToken } from "../../../utils/jwt.utils";

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/health", healthRoutes);

const ORIGINAL_ADMIN_IDS = process.env.ADMIN_TWITCH_USER_IDS;

function adminToken(): string {
  return signAccessToken({
    twitchUserId: "admin-1",
    displayName: "Admin",
    role: "streamer",
  });
}

function nonAdminToken(): string {
  return signAccessToken({
    twitchUserId: "user-1",
    displayName: "User",
    role: "streamer",
  });
}

describe("health.routes auth wiring (L1)", () => {
  beforeEach(() => {
    process.env.ADMIN_TWITCH_USER_IDS = "admin-1";
  });

  afterEach(() => {
    if (ORIGINAL_ADMIN_IDS === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = ORIGINAL_ADMIN_IDS;
    }
  });

  it.each(["/detailed", "/listeners", "/distributed"])(
    "GET %s returns 401 without a token",
    async (path) => {
      const res = await request(app).get(`/api/health${path}`);
      expect(res.status).toBe(401);
    }
  );

  it.each(["/detailed", "/listeners", "/distributed"])(
    "GET %s returns 403 for a non-admin streamer",
    async (path) => {
      const res = await request(app)
        .get(`/api/health${path}`)
        .set("Cookie", [`auth_token=${nonAdminToken()}`]);
      expect(res.status).toBe(403);
    }
  );

  it.each(["/detailed", "/listeners", "/distributed"])(
    "GET %s returns 200 for an admin streamer",
    async (path) => {
      const res = await request(app)
        .get(`/api/health${path}`)
        .set("Cookie", [`auth_token=${adminToken()}`]);
      expect(res.status).toBe(200);
    }
  );

  it("GET / and /ping stay public without a token", async () => {
    expect((await request(app).get("/api/health/")).status).toBe(200);
    expect((await request(app).get("/api/health/ping")).status).toBe(200);
  });
});
