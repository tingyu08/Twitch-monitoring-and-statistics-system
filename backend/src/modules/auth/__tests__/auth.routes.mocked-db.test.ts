import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";
import { signAccessToken } from "../../../utils/jwt.utils";
import { requireAuth, getMeHandler } from "../auth.routes";

// US：getMeHandler 以 DB 為準查 streamer/channel 顯示值；此測試
// 只驗 JWT 路徑，mock 查無列 → 退回 JWT 值（不連真 DB）。
// AEZ：原名 auth.integration 名實不符（mock prisma、自組 app），
// 改名 mocked-db；真 DB 整合見 __tests__/integration/http-db.pg。
jest.mock("../../../db/prisma", () => ({
  prisma: {
    streamer: { findUnique: jest.fn().mockResolvedValue(null) },
    channel: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));

// Mock environment variables
process.env.APP_JWT_SECRET = "test-secret-key-for-integration-testing";
process.env.FRONTEND_URL = "http://localhost:3000";

describe("Auth routes (mocked DB)", () => {
  let app: express.Application;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.get("/api/auth/me", requireAuth(), getMeHandler);
  });

  describe("GET /api/auth/me", () => {
    it("should return 401 when no token is provided", async () => {
      const response = await request(app).get("/api/auth/me");

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({
        error: "Unauthorized",
      });
    });

    it("should return 401 when token is invalid", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Cookie", "auth_token=invalid.token.here");

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({
        error: "Invalid token",
      });
    });

    it("should return user info when token is valid", async () => {
      const payload = {
        streamerId: "streamer_123",
        twitchUserId: "twitch_456",
        displayName: "Test Streamer",
        avatarUrl: "https://example.com/avatar.jpg",
        channelUrl: "https://www.twitch.tv/teststreamer",
        role: "streamer" as const,
      };
      const token = signAccessToken(payload);

      const response = await request(app).get("/api/auth/me").set("Cookie", `auth_token=${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        streamerId: payload.streamerId,
        twitchUserId: payload.twitchUserId,
        displayName: payload.displayName,
        avatarUrl: payload.avatarUrl,
        channelUrl: payload.channelUrl,
      });
    });
  });
});
