/**
 * eventsub.routes.ts 測試
 */

jest.mock("../../services/twurple-eventsub.service", () => ({
  twurpleEventSubService: {
    getStatus: jest.fn().mockReturnValue({ initialized: false }),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";
import { eventSubRoutes } from "../eventsub.routes";
import { twurpleEventSubService } from "../../services/twurple-eventsub.service";
import { signAccessToken } from "../../modules/auth/jwt.utils";

describe("EventSub Routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ============================================================
  // GET /eventsub/status — 第 3 輪審查 L2：必須登入且為管理員
  // ============================================================
  describe("GET /eventsub/status — auth", () => {
    const authApp = express();
    authApp.use(express.json());
    authApp.use(cookieParser());
    authApp.use("/eventsub", eventSubRoutes);

    const ORIGINAL_ADMIN_IDS = process.env.ADMIN_TWITCH_USER_IDS;

    beforeEach(() => {
      process.env.ADMIN_TWITCH_USER_IDS = "admin-1";
      process.env.EVENTSUB_ENABLED = "true";
      process.env.EVENTSUB_CALLBACK_URL = "https://example.com/eventsub";
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: true });
    });

    afterEach(() => {
      if (ORIGINAL_ADMIN_IDS === undefined) {
        delete process.env.ADMIN_TWITCH_USER_IDS;
      } else {
        process.env.ADMIN_TWITCH_USER_IDS = ORIGINAL_ADMIN_IDS;
      }
      delete process.env.EVENTSUB_ENABLED;
      delete process.env.EVENTSUB_CALLBACK_URL;
    });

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

    it("returns 401 without a token", async () => {
      const res = await request(authApp).get("/eventsub/status");
      expect(res.status).toBe(401);
    });

    it("returns 403 for a non-admin streamer", async () => {
      const res = await request(authApp)
        .get("/eventsub/status")
        .set("Cookie", [`auth_token=${nonAdminToken()}`]);
      expect(res.status).toBe(403);
    });

    it("returns 200 for an admin streamer", async () => {
      const res = await request(authApp)
        .get("/eventsub/status")
        .set("Cookie", [`auth_token=${adminToken()}`]);
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("initialized");
      expect(res.body).toHaveProperty("enabled");
      expect(res.body).toHaveProperty("callbackUrl", "https://example.com/eventsub");
    });
  });

  // UE：舊版手寫 callback 已刪除，殘留訂閱打來應回 404（Twurple 走 /api/eventsub）
  it("POST /eventsub/callback returns 404 (legacy handler removed)", async () => {
    const app = express();
    app.use(express.json());
    app.use("/eventsub", eventSubRoutes);
    const res = await request(app).post("/eventsub/callback").send({ challenge: "x" });
    expect(res.status).toBe(404);
  });
});
