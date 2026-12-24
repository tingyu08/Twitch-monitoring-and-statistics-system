/**
 * eventsub.routes.ts 測試
 */

jest.mock("../../middleware/eventsub.middleware", () => ({
  verifyEventSubSignature: jest.fn((_req, _res, next) => next()),
  EVENTSUB_MESSAGE_TYPE: {
    NOTIFICATION: "notification",
    VERIFICATION: "webhook_callback_verification",
    REVOCATION: "revocation",
  },
}));

jest.mock("../../services/eventsub.service", () => ({
  eventSubService: {
    handleStreamOnline: jest.fn().mockResolvedValue(undefined),
    handleStreamOffline: jest.fn().mockResolvedValue(undefined),
    handleChannelUpdate: jest.fn().mockResolvedValue(undefined),
    handleSubscription: jest.fn().mockResolvedValue(undefined),
    handleCheer: jest.fn().mockResolvedValue(undefined),
  },
  EVENTSUB_TYPES: {
    STREAM_ONLINE: "stream.online",
    STREAM_OFFLINE: "stream.offline",
    CHANNEL_UPDATE: "channel.update",
    CHANNEL_SUBSCRIBE: "channel.subscribe",
    CHANNEL_SUBSCRIPTION_MESSAGE: "channel.subscription.message",
    CHANNEL_CHEER: "channel.cheer",
  },
}));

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
import { verifyEventSubSignature } from "../../middleware/eventsub.middleware";
import { eventSubService } from "../../services/eventsub.service";
import { twurpleEventSubService } from "../../services/twurple-eventsub.service";
import { signAccessToken } from "../../modules/auth/jwt.utils";

// 第 3 輪審查 L2：測試 app 刻意不掛全域 express.json()——正式環境的 app.ts
// 也會跳過 /eventsub 路徑，body 只由 router 層的 json({ verify }) 解析，
// 這樣 rawBody 才會正確設定。以前這裡掛了全域解析器，正好複製了正式環境的 bug。
const app = express();
app.use("/eventsub", eventSubRoutes);

// removed makeEventSubMiddleware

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

  it("stores rawBody when router-level json parser runs", async () => {
    const rawApp = express();
    rawApp.use("/eventsub", eventSubRoutes);

    let capturedRawBody: unknown;
    (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
      (req: any, _res: any, next: any) => {
        // 第 3 輪審查 L2：以前這個案例沒有真的檢查 rawBody；現在斷言 router 層
        // 的 json({ verify }) 確實把原始 body 存進 req.rawBody。
        capturedRawBody = req.rawBody;
        req.eventsubMessageType = "webhook_callback_verification";
        next();
      }
    );

    const res = await request(rawApp)
      .post("/eventsub/callback")
      .set("Content-Type", "application/json")
      .send('{"challenge":"raw-check"}');

    expect(res.status).toBe(200);
    expect(res.text).toBe("raw-check");
    expect(capturedRawBody).toBe('{"challenge":"raw-check"}');
  });

  // ============================================================
  // POST /eventsub/callback – verification
  // ============================================================
  describe("POST /eventsub/callback – challenge verification", () => {
    it("responds with challenge string", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        (req: any, _res: any, next: any) => {
          req.eventsubMessageType = "webhook_callback_verification";
          next();
        }
      );

      const res = await request(app)
        .post("/eventsub/callback")
        .send({ challenge: "test-challenge" });

      expect(res.status).toBe(200);
      expect(res.text).toBe("test-challenge");
    });
  });

  // ============================================================
  // POST /eventsub/callback – revocation
  // ============================================================
  describe("POST /eventsub/callback – revocation", () => {
    it("returns 204 on revocation", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        (req: any, _res: any, next: any) => {
          req.eventsubMessageType = "revocation";
          next();
        }
      );

      const res = await request(app)
        .post("/eventsub/callback")
        .send({ subscription: { type: "stream.online", status: "revoked" } });

      expect(res.status).toBe(204);
    });
  });

  // ============================================================
  // POST /eventsub/callback – notification events
  // ============================================================
  describe("POST /eventsub/callback – notifications", () => {
    function makeNotificationMiddleware(eventType: string) {
      return (req: any, _res: any, next: any) => {
        req.eventsubMessageType = "notification";
        req.body = {
          subscription: { type: eventType },
          event: { broadcaster_user_id: "123", broadcaster_user_login: "testuser" },
        };
        next();
      };
    }

    it("handles stream.online when twurple is inactive", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("stream.online")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleStreamOnline).toHaveBeenCalled();
    });

    it("skips stream.online when twurple is active", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: true });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("stream.online")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleStreamOnline).not.toHaveBeenCalled();
    });

    it("handles stream.offline when twurple is inactive", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("stream.offline")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleStreamOffline).toHaveBeenCalled();
    });

    it("skips stream.offline when twurple is active", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: true });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("stream.offline")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleStreamOffline).not.toHaveBeenCalled();
    });

    it("handles channel.update", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("channel.update")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleChannelUpdate).toHaveBeenCalled();
    });

    it("handles channel.subscribe", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("channel.subscribe")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleSubscription).toHaveBeenCalled();
    });

    it("handles channel.subscription.message", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("channel.subscription.message")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleSubscription).toHaveBeenCalled();
    });

    it("handles channel.cheer", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("channel.cheer")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleCheer).toHaveBeenCalled();
    });

    it("handles unknown event type gracefully", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("unknown.event.type")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
    });

    it("returns 500 when handler throws error", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        makeNotificationMiddleware("stream.online")
      );
      (eventSubService.handleStreamOnline as jest.Mock).mockRejectedValueOnce(
        new Error("handler error")
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // 第 6 輪審查 EQ：production 未啟用 EventSub / Twurple 時舊 callback 回 404
  // ============================================================
  describe("POST /eventsub/callback – production gate (EQ)", () => {
    const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

    function onlineNotification(req: any, _res: any, next: any) {
      req.eventsubMessageType = "notification";
      req.body = {
        subscription: { type: "stream.online" },
        event: { broadcaster_user_id: "123", broadcaster_user_login: "testuser" },
      };
      next();
    }

    beforeEach(() => {
      process.env.NODE_ENV = "production";
    });

    afterEach(() => {
      process.env.NODE_ENV = ORIGINAL_NODE_ENV;
      delete process.env.EVENTSUB_ENABLED;
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });
    });

    it("returns 404 when EVENTSUB_ENABLED is not true", async () => {
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: true });

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(404);
      expect(verifyEventSubSignature).not.toHaveBeenCalled();
      expect(eventSubService.handleStreamOnline).not.toHaveBeenCalled();
    });

    it("returns 404 when enabled but Twurple is not initialized", async () => {
      process.env.EVENTSUB_ENABLED = "true";
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(404);
      expect(verifyEventSubSignature).not.toHaveBeenCalled();
      expect(eventSubService.handleStreamOnline).not.toHaveBeenCalled();
    });

    it("passes through to signature check when enabled and Twurple is active", async () => {
      process.env.EVENTSUB_ENABLED = "true";
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: true });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        (req: any, _res: any, next: any) => {
          req.eventsubMessageType = "notification";
          req.body = { subscription: { type: "channel.update" }, event: {} };
          next();
        }
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(verifyEventSubSignature).toHaveBeenCalled();
      expect(eventSubService.handleChannelUpdate).toHaveBeenCalled();
    });

    it("keeps legacy callback reachable outside production", async () => {
      process.env.NODE_ENV = "development";
      (twurpleEventSubService.getStatus as jest.Mock).mockReturnValue({ initialized: false });
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(onlineNotification);

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(204);
      expect(eventSubService.handleStreamOnline).toHaveBeenCalled();
    });
  });

  // ============================================================
  // POST /eventsub/callback – unknown message type
  // ============================================================
  describe("POST /eventsub/callback – unknown message type", () => {
    it("returns 400 for unknown message type", async () => {
      (verifyEventSubSignature as jest.Mock).mockImplementationOnce(
        (req: any, _res: any, next: any) => {
          req.eventsubMessageType = "unknown_type";
          next();
        }
      );

      const res = await request(app).post("/eventsub/callback").send({});
      expect(res.status).toBe(400);
    });
  });
});
