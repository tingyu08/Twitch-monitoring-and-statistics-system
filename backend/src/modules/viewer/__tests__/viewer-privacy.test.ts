import type { Response, NextFunction } from "express";

import type { AuthRequest } from "../../auth/auth.middleware";
import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";

// Mock Services FIRST
jest.mock("../../../services/privacy-consent.service", () => ({
  // viewer.schema.ts and viewer-privacy.controller.ts iterate the real field list at load time.
  PRIVACY_COLLECT_FIELDS: jest.requireActual("../../../services/privacy-consent.service")
    .PRIVACY_COLLECT_FIELDS,
  CURRENT_CONSENT_VERSION: 2,
  DEFAULT_COLLECT_SETTINGS: jest.requireActual("../../../services/privacy-consent.service")
    .DEFAULT_COLLECT_SETTINGS,
  hasValidConsent: jest.requireActual("../../../services/privacy-consent.service").hasValidConsent,
  privacyConsentService: {
    getAllConsentStatus: jest.fn(),
    updateConsent: jest.fn(),
  },
}));

jest.mock("../../../services/follow-sync.service", () => ({
  triggerFollowSyncAfterConsent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../../services/account-deletion.service", () => ({
  accountDeletionService: {
    requestDeletion: jest.fn(),
    cancelDeletion: jest.fn(),
    getDeletionStatus: jest.fn(),
  },
}));

jest.mock("../../../services/data-export.service", () => ({
  dataExportService: {
    createExportJob: jest.fn(),
    getExportJob: jest.fn(),
  },
}));

// Mock Prisma
jest.mock("../../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(async (cb: (tx: Record<string, unknown>) => Promise<unknown>) =>
      cb({
        viewer: {
          update: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: jest
            .fn()
            .mockResolvedValue({ consentedAt: new Date("2026-02-26T10:00:00.000Z") }),
        },
        viewerPrivacyConsent: {
          upsert: jest.fn().mockResolvedValue({ consentVersion: "v2.0" }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        privacyAuditLog: { create: jest.fn() },
      })
    ),
    viewer: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    privacyAuditLog: {
      create: jest.fn(),
    },
    viewerChannelMessage: {
      deleteMany: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
      findFirst: jest.fn(),
    },
    viewerChannelMessageDailyAgg: {
      deleteMany: jest.fn(),
      count: jest.fn(),
    },
    userFollow: {
      count: jest.fn(),
    },
  },
}));

// Import prisma after mock
import { prisma as mockPrismaClient } from "../../../db/prisma";

// Mock Auth Middleware
jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: () => (req: AuthRequest, _res: Response, next: NextFunction) => {
    req.user = { twitchUserId: "test-twitch-id", role: "viewer" } as NonNullable<
      AuthRequest["user"]
    >;
    next();
  },
}));

// Mock other controllers used in routes
jest.mock("../viewer.controller", () => ({
  ViewerController: jest.fn().mockImplementation(() => ({
    consent: jest.fn((_req, res) => res.json({ success: true })),
    getChannelStats: jest.fn(),
    getChannels: jest.fn(),
    getChannelDetailAll: jest.fn(),
  })),
}));
jest.mock("../viewer-message-stats.controller", () => ({
  ViewerMessageStatsController: jest.fn().mockImplementation(() => ({
    getMessageStats: jest.fn(),
  })),
}));
jest.mock("../dashboard-layout.controller", () => ({
  dashboardLayoutController: {
    saveLayout: jest.fn(),
    getLayout: jest.fn(),
    resetLayout: jest.fn(),
  },
}));

// NOW import app and routes
const app = express();
app.use(express.json());
app.use(cookieParser());

import { viewerApiRoutes } from "../viewer.routes";
app.use("/api/viewer", viewerApiRoutes);

import { privacyConsentService } from "../../../services/privacy-consent.service";
import { accountDeletionService } from "../../../services/account-deletion.service";
import { dataExportService } from "../../../services/data-export.service";
import { ViewerController } from "../viewer.controller";

// viewer.routes.ts runs `new ViewerController()` once at import time. Capture that instance now:
// the beforeEach below calls jest.clearAllMocks(), which wipes ViewerController.mock.results.
const viewerControllerInstance = (ViewerController as unknown as jest.Mock).mock.results[0]!.value;

describe("Viewer Privacy Routes", () => {
  const mockViewer = {
    id: "viewer-1",
    twitchUserId: "test-twitch-id",
    displayName: "Test User",
    consentedAt: new Date(),
    consentVersion: 2,
    isAnonymized: false,
    collectionPaused: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (mockPrismaClient.viewer.findUnique as jest.Mock).mockResolvedValue(mockViewer);
  });

  describe("GET /pref/status", () => {
    it("should return consent settings", async () => {
      const mockSettings = { collectDailyWatchTime: true };
      (privacyConsentService.getAllConsentStatus as jest.Mock).mockResolvedValue(mockSettings);

      const res = await request(app).get("/api/viewer/pref/status");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.settings).toEqual(mockSettings);
    });
  });

  describe("PATCH /pref/status", () => {
    it("should update consent settings", async () => {
      const updatePayload = { collectDailyWatchTime: false };
      (privacyConsentService.updateConsent as jest.Mock).mockResolvedValue(updatePayload);
      (mockPrismaClient.privacyAuditLog.create as jest.Mock).mockResolvedValue({});

      const res = await request(app).patch("/api/viewer/pref/status").send(updatePayload);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      // 舊測試只斷言 200，schema 刪掉欄位也抓不到；
      // 改斷言 updateConsent 收到前端送的欄位原樣。
      expect(privacyConsentService.updateConsent).toHaveBeenCalledWith(
        "viewer-1",
        { collectDailyWatchTime: false },
        expect.anything()
      );
    });

    it("should reject a misspelled field (strict schema)", async () => {
      const res = await request(app)
        .patch("/api/viewer/pref/status")
        .send({ collectChatMessage: false });

      expect(res.status).toBe(400);
    });

    it("should reject an empty body", async () => {
      const res = await request(app).patch("/api/viewer/pref/status").send({});

      expect(res.status).toBe(400);
    });
  });

  describe("PUT /privacy/settings (H1)", () => {
    it("should reject a missing pauseCollection", async () => {
      const res = await request(app).put("/api/viewer/privacy/settings").send({});

      expect(res.status).toBe(400);
    });

    it("should accept { pauseCollection: true }", async () => {
      (mockPrismaClient.viewer.update as jest.Mock).mockResolvedValue({});

      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: true });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it("should reject the removed dead fields", async () => {
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: true, dataRetentionDays: 30 });

      expect(res.status).toBe(400);
    });
  });

  describe("POST /consent (H1)", () => {
    // ViewerController 在此檔案是 mock（第 64-70 行），POST /consent 在這裡
    // 只能驗證 schema：controller 有沒有被叫到、req.body 是不是解析後的欄位。
    const getConsentMock = () => viewerControllerInstance.consent as jest.Mock;

    it("accepts { consented, consentVersion } and passes the parsed body through", async () => {
      const res = await request(app)
        .post("/api/viewer/consent")
        .send({ consented: true, consentVersion: 3 });

      expect(res.status).toBe(200);
      const consentMock = getConsentMock();
      expect(consentMock).toHaveBeenCalled();
      expect(consentMock.mock.calls[0][0].body).toEqual({
        consented: true,
        consentVersion: 3,
      });
    });

    it("rejects the old field name { consent }", async () => {
      const res = await request(app).post("/api/viewer/consent").send({ consent: true });

      expect(res.status).toBe(400);
    });
  });

  describe("POST /pref/opt-all", () => {
    it("should accept all consents", async () => {
      (mockPrismaClient.viewer.update as jest.Mock).mockResolvedValue({});
      (mockPrismaClient.privacyAuditLog.create as jest.Mock).mockResolvedValue({});

      const res = await request(app).post("/api/viewer/pref/opt-all");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe("POST /privacy/export", () => {
    it("should request data export", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        message: "Export started",
        job: { id: "job-1", status: "pending" },
      });

      const res = await request(app).post("/api/viewer/privacy/export");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.jobId).toBe("job-1");
    });
  });

  describe("GET /privacy/data-summary", () => {
    it("should return data summary", async () => {
      (mockPrismaClient.viewerChannelMessage.count as jest.Mock).mockResolvedValue(100);
      (mockPrismaClient.viewerChannelMessageDailyAgg.count as jest.Mock).mockResolvedValue(10);
      (mockPrismaClient.userFollow.count as jest.Mock).mockResolvedValue(7);
      (mockPrismaClient.viewerChannelMessage.findFirst as jest.Mock).mockResolvedValue({
        timestamp: new Date(),
      });

      const res = await request(app).get("/api/viewer/privacy/data-summary");

      expect(res.status).toBe(200);
      expect(res.body.totalMessages).toBe(100);
      expect(res.body.channelCount).toBe(7);
    });
  });

  describe("POST /privacy/delete-account", () => {
    it("should request account deletion", async () => {
      (accountDeletionService.requestDeletion as jest.Mock).mockResolvedValue({
        success: true,
        message: "Deletion scheduled",
        scheduledAt: new Date(),
      });

      const res = await request(app).post("/api/viewer/privacy/delete-account");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe("POST /privacy/cancel-deletion", () => {
    it("should cancel account deletion", async () => {
      (accountDeletionService.cancelDeletion as jest.Mock).mockResolvedValue({
        success: true,
        message: "Deletion cancelled",
      });

      const res = await request(app).post("/api/viewer/privacy/cancel-deletion");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });
});
