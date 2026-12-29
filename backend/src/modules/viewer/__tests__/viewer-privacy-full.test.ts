import type { Response, NextFunction } from "express";

import { fake } from "../../../../test-helpers/private-access";
import type { AuthRequest } from "../../auth/auth.middleware";
/**
 * viewer-privacy.controller.ts 完整測試
 * 覆蓋所有方法的 happy path、error path、auth failure 分支
 */

// ---- Mocks (must come first) ----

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
    processExportJob: jest.fn(),
    // exportJob 狀態轉移移入 dataExportService，prisma 參數鎖在該 service 測試
    markExportJobEnqueueFailed: jest.fn(),
    markExportJobFileMissing: jest.fn(),
  },
}));

jest.mock("../../../utils/data-export-queue", () => ({
  dataExportQueue: {
    process: jest.fn(),
    add: jest.fn(),
  },
}));

jest.mock("../../../db/prisma", () => {
  const prisma: Record<string, unknown> = {
    viewer: {
      findUnique: jest.fn(),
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
    privacyAuditLog: {
      create: jest.fn(),
    },
    exportJob: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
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
    // 清除訊息同 tx 連衍生統計一起清
    viewerChannelLifetimeStats: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    viewerChannelDailyStat: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    viewerChannelSummary: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ id: "viewer-1" }]),
    // tx 外分批預刪訊息 + 每配對碰最新 daily 列
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  prisma.$transaction = jest.fn(async (cb: (tx: Record<string, unknown>) => Promise<unknown>) =>
    cb(prisma)
  );
  return { prisma };
});

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotByTwitchUserId: jest.fn(),
  invalidateViewerAuthSnapshot: jest.fn(),
}));

jest.mock("../../../services/viewer-message.repository", () => ({
  viewerMessageRepository: { invalidateViewerLookupCache: jest.fn() },
}));

// 清除訊息後清 viewer tag 快取
jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(1) },
}));

jest.mock("fs", () => ({
  existsSync: jest.fn(),
}));

// Mock other controllers used in viewer.routes.ts
jest.mock("../viewer.controller", () => ({
  ViewerController: jest.fn().mockImplementation(() => ({
    consent: jest.fn(),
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
jest.mock("../viewer-lifetime-stats.controller", () => ({
  viewerLifetimeStatsController: {
    getLifetimeStats: jest.fn(),
  },
}));
jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: () => (req: AuthRequest, _res: Response, next: NextFunction) => {
    req.user = { twitchUserId: "test-twitch-id", role: "viewer" } as NonNullable<
      AuthRequest["user"]
    >;
    next();
  },
}));
jest.mock("../../../middlewares/validate.middleware", () => ({
  validateRequest: () => (_req: AuthRequest, _res: Response, next: NextFunction) => next(),
}));
jest.mock("../../../middlewares/cache-control.middleware", () => ({
  noCache: (_req: AuthRequest, _res: Response, next: NextFunction) => next(),
}));
jest.mock("../../../services/chat-listener-manager", () => ({
  chatListenerManager: { requestListen: jest.fn().mockResolvedValue(true) },
}));

// ---- App setup ----

import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";

const app = express();
app.use(express.json());
app.use(cookieParser());

import { viewerApiRoutes } from "../viewer.routes";
app.use("/api/viewer", viewerApiRoutes);

// ---- Imports after mocks ----

import { prisma as mockPrisma } from "../../../db/prisma";
import { privacyConsentService } from "../../../services/privacy-consent.service";
import { accountDeletionService } from "../../../services/account-deletion.service";
import { dataExportService } from "../../../services/data-export.service";
import { dataExportQueue } from "../../../utils/data-export-queue";
import {
  getViewerAuthSnapshotByTwitchUserId,
  invalidateViewerAuthSnapshot,
} from "../../../services/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../../../services/viewer-message.repository";
import { logger } from "../../../utils/logger";
import { cacheManager } from "../../../utils/cache-manager";
import * as fs from "fs";

// ---- Fixtures ----

const MOCK_VIEWER = {
  id: "viewer-1",
  twitchUserId: "test-twitch-id",
  displayName: "Tester",
  consentedAt: new Date("2024-01-01"),
  isAnonymized: false,
  collectionPaused: false,
  consentVersion: 2,
};

// ---- Helper ----

function mockViewerFound(viewer = MOCK_VIEWER) {
  (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockResolvedValue(viewer);
}

function mockViewerNotFound() {
  (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockResolvedValue(null);
}

// ---- Tests ----

describe("ViewerPrivacyController – getViewerFromRequest null path (line 28)", () => {
  it("returns 401 when req.user has no twitchUserId", async () => {
    // Override the auth middleware mock for this specific test
    const testApp = express();
    testApp.use(express.json());
    testApp.use(cookieParser());

    // Create a middleware that sets req.user WITHOUT twitchUserId
    testApp.use((req: AuthRequest, _res: Response, next: NextFunction) => {
      req.user = { role: "viewer" } as NonNullable<AuthRequest["user"]>; // no twitchUserId
      next();
    });

    // Mount only the privacy routes directly
    const { ViewerPrivacyController } = await import("../viewer-privacy.controller");
    const privacyCtrl = new ViewerPrivacyController();
    testApp.get("/test-consent", (req: AuthRequest, res: Response) =>
      privacyCtrl.getConsentSettings(req, res)
    );

    const res = await request(testApp).get("/test-consent");
    expect(res.status).toBe(401);
  });
});

describe("ViewerPrivacyController – export worker registration", () => {
  it("does not start the export worker on import or instantiation", async () => {
    // worker 集中由 server.ts 的 startWorkers() 註冊（見 workers.test.ts），
    // import 路由／建立 controller 不可啟動 worker。
    const { ViewerPrivacyController } = await import("../viewer-privacy.controller");
    new ViewerPrivacyController();
    expect(dataExportQueue.process).not.toHaveBeenCalled();
  });
});

describe("ViewerPrivacyController – clearChannelMessages missing channelId (lines 576-577)", () => {
  beforeEach(() => {
    (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockResolvedValue(MOCK_VIEWER);
  });

  it("returns 400 when channelId param is missing", async () => {
    const { ViewerPrivacyController } = await import("../viewer-privacy.controller");
    const ctrl = new ViewerPrivacyController();

    const req = fake<AuthRequest>({ user: { twitchUserId: "test-twitch-id" }, params: {} });
    const res = fake<Response>({ status: jest.fn().mockReturnThis(), json: jest.fn() });

    await ctrl.clearChannelMessages(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: "channelId 為必填", code: "BAD_REQUEST" });
  });
});

describe("ViewerPrivacyController – getExportStatus missing jobId (lines 258-259)", () => {
  beforeEach(() => {
    (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockResolvedValue(MOCK_VIEWER);
  });

  it("returns 400 when jobId param is missing", async () => {
    const { ViewerPrivacyController } = await import("../viewer-privacy.controller");
    const ctrl = new ViewerPrivacyController();

    const req = fake<AuthRequest>({ user: { twitchUserId: "test-twitch-id" }, params: {} });
    const res = fake<Response>({ status: jest.fn().mockReturnThis(), json: jest.fn() });

    await ctrl.getExportStatus(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: "jobId 為必填", code: "BAD_REQUEST" });
  });
});

describe("ViewerPrivacyController – downloadExport missing jobId (lines 307-308)", () => {
  beforeEach(() => {
    (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockResolvedValue(MOCK_VIEWER);
  });

  it("returns 400 when jobId param is missing", async () => {
    const { ViewerPrivacyController } = await import("../viewer-privacy.controller");
    const ctrl = new ViewerPrivacyController();

    const req = fake<AuthRequest>({ user: { twitchUserId: "test-twitch-id" }, params: {} });
    const res = fake<Response>({ status: jest.fn().mockReturnThis(), json: jest.fn() });

    await ctrl.downloadExport(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: "jobId 為必填", code: "BAD_REQUEST" });
  });
});

describe("ViewerPrivacyController – full coverage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: viewer found
    mockViewerFound();
    // Default: dataExportQueue.process does nothing (already initialized)
  });

  // ============================================================
  // getConsentSettings  GET /pref/status
  // ============================================================
  describe("GET /api/viewer/pref/status", () => {
    it("returns consent settings (happy path)", async () => {
      const mockSettings = { collectDailyWatchTime: true };
      (privacyConsentService.getAllConsentStatus as jest.Mock).mockResolvedValue(mockSettings);

      const res = await request(app).get("/api/viewer/pref/status");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.settings).toEqual(mockSettings);
      expect(res.body.hasConsent).toBe(true);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/pref/status");
      expect(res.status).toBe(401);
    });

    it("returns 500 on service error", async () => {
      (privacyConsentService.getAllConsentStatus as jest.Mock).mockRejectedValue(
        new Error("db error")
      );
      const res = await request(app).get("/api/viewer/pref/status");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // updateConsentSettings  PATCH /pref/status
  // ============================================================
  describe("PATCH /api/viewer/pref/status", () => {
    it("updates consent settings (happy path)", async () => {
      const body = { collectDailyWatchTime: false };
      (privacyConsentService.updateConsent as jest.Mock).mockResolvedValue(body);
      (mockPrisma.privacyAuditLog.create as jest.Mock).mockResolvedValue({});

      const res = await request(app).patch("/api/viewer/pref/status").send(body);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    // 擴充功能心跳以快取的 auth snapshot 判斷每日觀看時數是否停收；切換後
    // 不失效，重新開啟的使用者最久 60 秒內的心跳仍會被當成停收而丟棄。
    // 與心跳無關的開關不必清（會連帶清掉登入驗證的快取）。
    it.each([
      [{ collectDailyWatchTime: false }, 1],
      [{ collectDailyWatchTime: true }, 1],
      [{ collectRankings: false }, 0],
    ])("invalidates auth snapshot only when daily watch time changes: %j", async (body, calls) => {
      (privacyConsentService.updateConsent as jest.Mock).mockResolvedValue(body);
      (mockPrisma.privacyAuditLog.create as jest.Mock).mockResolvedValue({});

      const res = await request(app).patch("/api/viewer/pref/status").send(body);

      expect(res.status).toBe(200);
      expect(invalidateViewerAuthSnapshot).toHaveBeenCalledTimes(calls);
      if (calls > 0) {
        expect(invalidateViewerAuthSnapshot).toHaveBeenCalledWith("viewer-1", "test-twitch-id");
      }
    });

    it("returns 400 for invalid fields", async () => {
      const res = await request(app).patch("/api/viewer/pref/status").send({ badField: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/無效的欄位/);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).patch("/api/viewer/pref/status").send({});
      expect(res.status).toBe(401);
    });

    it("returns 500 on service error", async () => {
      const body = { collectChatMessages: true };
      (privacyConsentService.updateConsent as jest.Mock).mockRejectedValue(new Error("fail"));

      const res = await request(app).patch("/api/viewer/pref/status").send(body);
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // acceptAllConsent  POST /pref/opt-all
  // ============================================================
  describe("POST /api/viewer/pref/opt-all", () => {
    it("accepts all consents (happy path)", async () => {
      (mockPrisma.viewer.update as jest.Mock).mockResolvedValue({});
      (mockPrisma.privacyAuditLog.create as jest.Mock).mockResolvedValue({});

      const res = await request(app).post("/api/viewer/pref/opt-all");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      // 同意後立刻失效 10 分鐘的訊息 lookup sentinel
      expect(viewerMessageRepository.invalidateViewerLookupCache).toHaveBeenCalledWith(
        "test-twitch-id"
      );
      // 同意後也要失效 auth snapshot
      expect(invalidateViewerAuthSnapshot).toHaveBeenCalledWith(
        expect.anything(),
        "test-twitch-id"
      );
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).post("/api/viewer/pref/opt-all");
      expect(res.status).toBe(401);
    });

    it("returns 500 on db error", async () => {
      (mockPrisma.viewerPrivacyConsent.upsert as jest.Mock).mockRejectedValueOnce(
        new Error("fail")
      );
      const res = await request(app).post("/api/viewer/pref/opt-all");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // requestExport  POST /privacy/export
  // ============================================================
  describe("POST /api/viewer/privacy/export", () => {
    it("queues export job (happy path, queued=true)", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: true,
        message: "queued",
        job: { id: "job-1", status: "pending", expiresAt: null },
      });
      (dataExportQueue.add as jest.Mock).mockResolvedValue("queued-id");

      const res = await request(app).post("/api/viewer/privacy/export");

      expect(res.status).toBe(200);
      expect(res.body.jobId).toBe("job-1");
      // 入列成功不得標 failed；add 參數（jobId + 優先級 5）鎖定
      expect(dataExportQueue.add).toHaveBeenCalledWith({ exportJobId: "job-1" }, 5);
      expect(dataExportService.markExportJobEnqueueFailed).not.toHaveBeenCalled();
    });

    it("returns immediate result when not queued (queued=false)", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: false,
        message: "done",
        job: { id: "job-2", status: "completed", expiresAt: null },
      });

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(200);
      expect(res.body.jobId).toBe("job-2");
      // queued=false 不入列、不標 failed
      expect(dataExportQueue.add).not.toHaveBeenCalled();
      expect(dataExportService.markExportJobEnqueueFailed).not.toHaveBeenCalled();
    });

    it("returns 400 when service returns failure", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: false,
        message: "already pending",
      });

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(400);
    });

    it("returns 500 when job id missing", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: false,
        job: null,
      });

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(500);
    });

    it("returns 503 when queue is full (add returns null)", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: true,
        job: { id: "job-3", status: "pending" },
      });
      (dataExportQueue.add as jest.Mock).mockResolvedValue(null);
      (dataExportService.markExportJobEnqueueFailed as jest.Mock).mockResolvedValue(undefined);

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        error: "匯出系統繁忙，請稍後再試",
        code: "SERVICE_UNAVAILABLE",
      });
      expect(dataExportQueue.add).toHaveBeenCalledWith({ exportJobId: "job-3" }, 5);
      // controller 精確傳 jobId+reason（佇列滿）；prisma 全文鎖在 service 測試
      expect(dataExportService.markExportJobEnqueueFailed).toHaveBeenCalledTimes(1);
      expect(dataExportService.markExportJobEnqueueFailed).toHaveBeenCalledWith({
        jobId: "job-3",
        reason: "queue-full",
      });
    });

    // add throw（連線錯誤）與佇列滿同樣標 failed 回 503，但 reason 分開
    it("returns 503 and marks failed when queue add throws", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: true,
        job: { id: "job-3b", status: "processing" },
      });
      const queueError = new Error("redis down");
      (dataExportQueue.add as jest.Mock).mockRejectedValue(queueError);
      (dataExportService.markExportJobEnqueueFailed as jest.Mock).mockResolvedValue(undefined);

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(503);
      expect(logger.error).toHaveBeenCalledWith("ViewerPrivacy", "匯出任務入列失敗", queueError);
      expect(dataExportService.markExportJobEnqueueFailed).toHaveBeenCalledWith({
        jobId: "job-3b",
        reason: "enqueue-error",
      });
    });

    // 標 failed 本身失敗（service throw，如 DB 錯誤；列已刪改 count=0
    // resolve 回 503）回 500 不是 503，mark 不可被包進 add 的 catch 吞掉；
    // 只看 500 是假綠（mock 漏方法 TypeError 也 500），故驗 logger 收到同一 error 與 body
    it("returns 500 when marking the export job failed throws", async () => {
      (dataExportService.createExportJob as jest.Mock).mockResolvedValue({
        success: true,
        queued: true,
        job: { id: "job-3c", status: "processing" },
      });
      (dataExportQueue.add as jest.Mock).mockResolvedValue(null);
      const markError = new Error("db down");
      (dataExportService.markExportJobEnqueueFailed as jest.Mock).mockRejectedValue(markError);

      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(500);
      expect(dataExportService.markExportJobEnqueueFailed).toHaveBeenCalledWith({
        jobId: "job-3c",
        reason: "queue-full",
      });
      expect(res.body).toEqual({ error: "請求資料匯出失敗", code: "INTERNAL_ERROR" });
      expect(logger.error).toHaveBeenCalledWith("ViewerPrivacy", "請求資料匯出失敗:", markError);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(401);
    });

    it("returns 500 on service throw", async () => {
      (dataExportService.createExportJob as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).post("/api/viewer/privacy/export");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // getExportStatus  GET /privacy/export/:jobId
  // ============================================================
  describe("GET /api/viewer/privacy/export/:jobId", () => {
    it("returns job status (happy path)", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-1",
        viewerId: MOCK_VIEWER.id,
        status: "completed",
        createdAt: new Date(),
        expiresAt: null,
        errorMessage: null,
        downloadPath: "/tmp/export.zip",
      });

      const res = await request(app).get("/api/viewer/privacy/export/job-1");
      expect(res.status).toBe(200);
      expect(res.body.job.downloadReady).toBe(true);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/privacy/export/job-1");
      expect(res.status).toBe(401);
    });

    it("returns 404 when job not found", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue(null);
      const res = await request(app).get("/api/viewer/privacy/export/missing");
      expect(res.status).toBe(404);
    });

    it("returns 403 when job belongs to another viewer", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-x",
        viewerId: "other-viewer",
        status: "pending",
      });
      const res = await request(app).get("/api/viewer/privacy/export/job-x");
      expect(res.status).toBe(403);
    });

    it("returns 500 on service throw", async () => {
      (dataExportService.getExportJob as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/viewer/privacy/export/job-err");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // downloadExport  GET /privacy/export/:jobId/download
  // ============================================================
  describe("GET /api/viewer/privacy/export/:jobId/download", () => {
    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/privacy/export/job-1/download");
      expect(res.status).toBe(401);
    });

    it("returns 404 when job not found", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue(null);
      const res = await request(app).get("/api/viewer/privacy/export/missing/download");
      expect(res.status).toBe(404);
    });

    it("returns 403 when job belongs to another viewer", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-x",
        viewerId: "other-viewer",
        status: "completed",
        downloadPath: "/tmp/a.zip",
        expiresAt: null,
      });
      const res = await request(app).get("/api/viewer/privacy/export/job-x/download");
      expect(res.status).toBe(403);
    });

    it("returns 400 when job not completed", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-p",
        viewerId: MOCK_VIEWER.id,
        status: "pending",
        downloadPath: null,
        expiresAt: null,
      });
      const res = await request(app).get("/api/viewer/privacy/export/job-p/download");
      expect(res.status).toBe(400);
    });

    it("returns 410 when file is expired", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-exp",
        viewerId: MOCK_VIEWER.id,
        status: "completed",
        downloadPath: "/tmp/exp.zip",
        expiresAt: new Date("2020-01-01"),
      });
      const res = await request(app).get("/api/viewer/privacy/export/job-exp/download");
      expect(res.status).toBe(410);
    });

    it("returns 404 when file does not exist on disk", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-nodisk",
        viewerId: MOCK_VIEWER.id,
        status: "completed",
        downloadPath: "/tmp/missing.zip",
        expiresAt: new Date(Date.now() + 86400000),
      });
      (fs.existsSync as jest.Mock).mockReturnValue(false);

      const res = await request(app).get("/api/viewer/privacy/export/job-nodisk/download");
      expect(res.status).toBe(404);
      // updateMany 帶擁有者條件，刪帳並行刪列不丟 P2025
      // controller 精確傳 {jobId, viewerId}；prisma data 全文鎖在 data-export.service 測試
      expect(dataExportService.markExportJobFileMissing).toHaveBeenCalledTimes(1);
      expect(dataExportService.markExportJobFileMissing).toHaveBeenCalledWith({
        jobId: "job-nodisk",
        viewerId: MOCK_VIEWER.id,
      });
      expect(res.body).toEqual({
        error: "匯出檔案不存在，請重新匯出",
        code: "NOT_FOUND",
      });
    });

    // 標 expired count=0（列已被刪帳並行刪掉，service 正常 resolve）仍回 404
    it("returns 404 when marking the missing file updates zero rows", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-gone",
        viewerId: MOCK_VIEWER.id,
        status: "completed",
        downloadPath: "/tmp/gone.zip",
        expiresAt: new Date(Date.now() + 86400000),
      });
      (fs.existsSync as jest.Mock).mockReturnValue(false);
      (dataExportService.markExportJobFileMissing as jest.Mock).mockResolvedValue(undefined);

      const res = await request(app).get("/api/viewer/privacy/export/job-gone/download");
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });

    // 標 expired throw 回 500（驗 logger 同一 error 防假綠）
    it("returns 500 when marking the missing file throws", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-markerr",
        viewerId: MOCK_VIEWER.id,
        status: "completed",
        downloadPath: "/tmp/markerr.zip",
        expiresAt: new Date(Date.now() + 86400000),
      });
      (fs.existsSync as jest.Mock).mockReturnValue(false);
      const markError = new Error("db down");
      (dataExportService.markExportJobFileMissing as jest.Mock).mockRejectedValue(markError);

      const res = await request(app).get("/api/viewer/privacy/export/job-markerr/download");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "下載匯出檔案失敗", code: "INTERNAL_ERROR" });
      expect(logger.error).toHaveBeenCalledWith("ViewerPrivacy", "下載匯出檔案失敗:", markError);
    });

    it("returns 500 on service throw", async () => {
      (dataExportService.getExportJob as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/viewer/privacy/export/job-err/download");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // requestDeleteAccount  POST /privacy/delete-account
  // ============================================================
  describe("POST /api/viewer/privacy/delete-account", () => {
    it("requests account deletion (happy path)", async () => {
      (accountDeletionService.requestDeletion as jest.Mock).mockResolvedValue({
        success: true,
        message: "scheduled",
        scheduledAt: new Date(),
      });
      const res = await request(app).post("/api/viewer/privacy/delete-account");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it("returns 400 when service returns failure", async () => {
      (accountDeletionService.requestDeletion as jest.Mock).mockResolvedValue({
        success: false,
        message: "already requested",
        scheduledAt: new Date(),
      });
      const res = await request(app).post("/api/viewer/privacy/delete-account");
      expect(res.status).toBe(400);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).post("/api/viewer/privacy/delete-account");
      expect(res.status).toBe(401);
    });

    it("returns 500 on service throw", async () => {
      (accountDeletionService.requestDeletion as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).post("/api/viewer/privacy/delete-account");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // cancelDeletion  POST /privacy/cancel-deletion
  // ============================================================
  describe("POST /api/viewer/privacy/cancel-deletion", () => {
    it("cancels deletion (happy path)", async () => {
      (accountDeletionService.cancelDeletion as jest.Mock).mockResolvedValue({
        success: true,
        message: "cancelled",
      });
      const res = await request(app).post("/api/viewer/privacy/cancel-deletion");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it("returns 400 when cancellation fails", async () => {
      (accountDeletionService.cancelDeletion as jest.Mock).mockResolvedValue({
        success: false,
        message: "no pending deletion",
      });
      const res = await request(app).post("/api/viewer/privacy/cancel-deletion");
      expect(res.status).toBe(400);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).post("/api/viewer/privacy/cancel-deletion");
      expect(res.status).toBe(401);
    });

    it("returns 500 on service throw", async () => {
      (accountDeletionService.cancelDeletion as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).post("/api/viewer/privacy/cancel-deletion");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // getDeletionStatus  GET /privacy/deletion-status
  // ============================================================
  describe("GET /api/viewer/privacy/deletion-status", () => {
    it("returns no pending deletion when none exists", async () => {
      (accountDeletionService.getDeletionStatus as jest.Mock).mockResolvedValue(null);
      const res = await request(app).get("/api/viewer/privacy/deletion-status");
      expect(res.status).toBe(200);
      expect(res.body.hasPendingDeletion).toBe(false);
    });

    it("returns deletion info with remaining days", async () => {
      const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      (accountDeletionService.getDeletionStatus as jest.Mock).mockResolvedValue({
        status: "pending",
        requestedAt: new Date(),
        executionScheduledAt: future,
      });
      const res = await request(app).get("/api/viewer/privacy/deletion-status");
      expect(res.status).toBe(200);
      expect(res.body.hasPendingDeletion).toBe(true);
      expect(res.body.remainingDays).toBeGreaterThan(0);
    });

    it("returns remainingDays=0 when scheduled in past", async () => {
      const past = new Date(Date.now() - 1000);
      (accountDeletionService.getDeletionStatus as jest.Mock).mockResolvedValue({
        status: "pending",
        requestedAt: new Date(),
        executionScheduledAt: past,
      });
      const res = await request(app).get("/api/viewer/privacy/deletion-status");
      expect(res.status).toBe(200);
      expect(res.body.remainingDays).toBe(0);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/privacy/deletion-status");
      expect(res.status).toBe(401);
    });

    it("returns 500 on service throw", async () => {
      (accountDeletionService.getDeletionStatus as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/viewer/privacy/deletion-status");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // updatePrivacySettings  PUT /privacy/settings
  // ============================================================
  describe("PUT /api/viewer/privacy/settings", () => {
    it("pauses data collection (happy path)", async () => {
      (mockPrisma.viewer.update as jest.Mock).mockResolvedValue({});
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: true });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.pauseCollection).toBe(true);
      // 暫停寫 collectionPaused，不再借用 isAnonymized
      expect(mockPrisma.viewer.update).toHaveBeenCalledWith({
        where: { id: "viewer-1" },
        data: { collectionPaused: true },
      });
    });

    it("resumes data collection", async () => {
      (mockPrisma.viewer.update as jest.Mock).mockResolvedValue({});
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: false });
      expect(res.status).toBe(200);
      expect(res.body.pauseCollection).toBe(false);
      expect(mockPrisma.viewer.update).toHaveBeenCalledWith({
        where: { id: "viewer-1" },
        data: { collectionPaused: false },
      });
    });

    it("returns 400 when pauseCollection is not boolean", async () => {
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: "yes" });
      expect(res.status).toBe(400);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: true });
      expect(res.status).toBe(401);
    });

    it("returns 500 on db error", async () => {
      (mockPrisma.viewer.update as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app)
        .put("/api/viewer/privacy/settings")
        .send({ pauseCollection: false });
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // getPrivacySettings  GET /privacy/settings
  // ============================================================
  describe("GET /api/viewer/privacy/settings", () => {
    it("returns privacy settings (happy path)", async () => {
      const res = await request(app).get("/api/viewer/privacy/settings");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("pauseCollection");
      expect(res.body).toHaveProperty("consentGivenAt");
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/privacy/settings");
      expect(res.status).toBe(401);
    });

    it("returns 500 on error", async () => {
      (getViewerAuthSnapshotByTwitchUserId as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/viewer/privacy/settings");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // clearAllMessages  DELETE /privacy/messages
  // ============================================================
  describe("DELETE /api/viewer/privacy/messages", () => {
    it("clears all messages (happy path)", async () => {
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockResolvedValue({ count: 42 });
      (mockPrisma.viewerChannelMessageDailyAgg.deleteMany as jest.Mock).mockResolvedValue({
        count: 10,
      });

      const res = await request(app).delete("/api/viewer/privacy/messages");
      expect(res.status).toBe(200);
      expect(res.body.deletedCount.messages).toBe(42);
      expect(res.body.deletedCount.aggregations).toBe(10);
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith(`viewer:${MOCK_VIEWER.id}`);
      // 衍生統計同 tx 歸零、純聊天列刪除
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      expect(mockPrisma.viewerChannelLifetimeStats.updateMany).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
        data: {
          totalMessages: 0,
          totalChatMessages: 0,
          totalSubscriptions: 0,
          totalCheers: 0,
          totalBits: 0,
          messagePercentile: 0,
        },
      });
      expect(mockPrisma.viewerChannelDailyStat.deleteMany).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id, watchSeconds: 0 },
      });
      // daily 只更新有訊息計數的列，另碰最新列推動重算
      expect(mockPrisma.viewerChannelDailyStat.updateMany).toHaveBeenCalledWith({
        where: {
          viewerId: MOCK_VIEWER.id,
          OR: [{ messageCount: { gt: 0 } }, { emoteCount: { gt: 0 } }],
        },
        data: { messageCount: 0, emoteCount: 0 },
      });
      expect(mockPrisma.$executeRaw).toHaveBeenCalled();
      // 清除必須寫 marker（全頻道 channelId=null），
      // 否則緩衝舊訊息寫回的防護整半邊沒有測試
      const markerInsert = (mockPrisma.$executeRaw as jest.Mock).mock.calls
        .map((args: unknown[]) => JSON.stringify(args))
        .find((sql: string) => sql.includes("INSERT INTO viewer_message_clear_markers"));
      expect(markerInsert).toBeDefined();
      expect(markerInsert).toContain("null");
      expect(mockPrisma.viewerChannelSummary.updateMany).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
        data: { messageCount: 0 },
      });
    });

    // 清快取失敗不影響刪除結果
    it("still returns 200 when cache invalidation fails", async () => {
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
      (mockPrisma.viewerChannelMessageDailyAgg.deleteMany as jest.Mock).mockResolvedValue({
        count: 1,
      });
      (cacheManager.invalidateTag as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

      const res = await request(app).delete("/api/viewer/privacy/messages");
      expect(res.status).toBe(200);
      expect(logger.warn).toHaveBeenCalledWith(
        "ViewerPrivacy",
        "清除訊息後失效 viewer 快取失敗",
        expect.any(Error)
      );
    });

    // 清除後的 log 只記數量，不得帶 viewer 識別資訊
    it("logs only counts without viewer identifiers", async () => {
      (logger.info as jest.Mock).mockClear();
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockResolvedValue({ count: 42 });
      (mockPrisma.viewerChannelMessageDailyAgg.deleteMany as jest.Mock).mockResolvedValue({
        count: 10,
      });

      const res = await request(app).delete("/api/viewer/privacy/messages");
      expect(res.status).toBe(200);

      const logged = JSON.stringify((logger.info as jest.Mock).mock.calls);
      expect(logged).toContain("42");
      expect(logged).not.toContain(MOCK_VIEWER.id);
      expect(logged).not.toContain(MOCK_VIEWER.twitchUserId);
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).delete("/api/viewer/privacy/messages");
      expect(res.status).toBe(401);
    });

    it("returns 500 on db error", async () => {
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockRejectedValue(
        new Error("fail")
      );
      const res = await request(app).delete("/api/viewer/privacy/messages");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // getExportStatus – missing jobId (lines 258-259)
  // ============================================================
  describe("GET /api/viewer/privacy/export/:jobId – missing jobId", () => {
    it("returns 400 when jobId is undefined/empty", async () => {
      // The route expects :jobId param. Sending an empty-ish value.
      // Since Express will always populate params.jobId for /:jobId routes,
      // we test with a dedicated unit call below.
    });
  });

  // ============================================================
  // downloadExport – missing jobId (lines 307-308) & file download (lines 341-342)
  // ============================================================
  describe("GET /api/viewer/privacy/export/:jobId/download – file download", () => {
    it("sends file download when export is completed and file exists (lines 341-342)", async () => {
      (dataExportService.getExportJob as jest.Mock).mockResolvedValue({
        id: "job-dl",
        viewerId: "viewer-1",
        status: "completed",
        downloadPath: "/tmp/exports/viewer-1-data.zip",
        expiresAt: new Date(Date.now() + 86400000), // future
        createdAt: new Date(),
      });
      (fs.existsSync as jest.Mock).mockReturnValue(true);

      const res = await request(app).get("/api/viewer/privacy/export/job-dl/download");
      // res.download will trigger a file send; in test it may 200 or fail to find file
      // The important thing is we reached the download path (not 400/401/404)
      expect(res.status).not.toBe(400);
      expect(res.status).not.toBe(401);
      // 檔案存在不得標 expired
      expect(dataExportService.markExportJobFileMissing).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // clearChannelMessages  DELETE /privacy/messages/:channelId
  // ============================================================
  describe("DELETE /api/viewer/privacy/messages/:channelId", () => {
    it("clears channel messages (happy path)", async () => {
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockResolvedValue({ count: 5 });
      (mockPrisma.viewerChannelMessageDailyAgg.deleteMany as jest.Mock).mockResolvedValue({
        count: 2,
      });

      const res = await request(app).delete("/api/viewer/privacy/messages/channel-123");
      expect(res.status).toBe(200);
      expect(res.body.deletedCount.messages).toBe(5);
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith(`viewer:${MOCK_VIEWER.id}`);
      // 單頻道清除只動該頻道配對
      expect(mockPrisma.viewerChannelLifetimeStats.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { viewerId: MOCK_VIEWER.id, channelId: "channel-123" } })
      );
      // 單頻道清除的 marker 必須帶該 channelId
      const channelMarkerInsert = (mockPrisma.$executeRaw as jest.Mock).mock.calls
        .map((args: unknown[]) => JSON.stringify(args))
        .find((sql: string) => sql.includes("INSERT INTO viewer_message_clear_markers"));
      expect(channelMarkerInsert).toBeDefined();
      expect(channelMarkerInsert).toContain("channel-123");
    });

    // 清除後的 log 只記數量，不得帶 viewer/channel 識別資訊
    it("logs only counts without viewer or channel identifiers", async () => {
      (logger.info as jest.Mock).mockClear();
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockResolvedValue({ count: 5 });
      (mockPrisma.viewerChannelMessageDailyAgg.deleteMany as jest.Mock).mockResolvedValue({
        count: 2,
      });

      const res = await request(app).delete("/api/viewer/privacy/messages/channel-xyz");
      expect(res.status).toBe(200);

      const logged = JSON.stringify((logger.info as jest.Mock).mock.calls);
      expect(logged).toContain("5");
      expect(logged).not.toContain(MOCK_VIEWER.id);
      expect(logged).not.toContain(MOCK_VIEWER.twitchUserId);
      expect(logged).not.toContain("channel-xyz");
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).delete("/api/viewer/privacy/messages/ch-1");
      expect(res.status).toBe(401);
    });

    it("returns 500 on db error", async () => {
      (mockPrisma.viewerChannelMessage.deleteMany as jest.Mock).mockRejectedValue(
        new Error("fail")
      );
      const res = await request(app).delete("/api/viewer/privacy/messages/ch-err");
      expect(res.status).toBe(500);
    });
  });

  // ============================================================
  // getDataSummary  GET /privacy/data-summary
  // ============================================================
  describe("GET /api/viewer/privacy/data-summary", () => {
    // 五支查詢 mockReset，避免 Once/rejected 殘留漏到下一例（clearAllMocks 不清實作）
    beforeEach(() => {
      (mockPrisma.viewerChannelMessage.count as jest.Mock).mockReset();
      (mockPrisma.viewerChannelMessageDailyAgg.count as jest.Mock).mockReset();
      (mockPrisma.viewerChannelMessage.groupBy as jest.Mock).mockReset();
      (mockPrisma.viewerChannelMessage.findFirst as jest.Mock).mockReset();
      (mockPrisma.userFollow.count as jest.Mock).mockReset();
    });

    it("returns data summary with date range (happy path)", async () => {
      (mockPrisma.viewerChannelMessage.count as jest.Mock).mockResolvedValue(100);
      (mockPrisma.viewerChannelMessageDailyAgg.count as jest.Mock).mockResolvedValue(10);
      // groupBy 誘餌 3 台、追蹤 120 台，結果須為 120
      (mockPrisma.viewerChannelMessage.groupBy as jest.Mock).mockResolvedValue([
        { channelId: "c1" },
        { channelId: "c2" },
        { channelId: "c3" },
      ]);
      (mockPrisma.userFollow.count as jest.Mock).mockResolvedValue(120);
      // oldest/newest 用不同時間且依 orderBy 回值，asc/desc 寫反會紅
      const oldest = new Date("2025-01-02T03:04:05.000Z");
      const newest = new Date("2026-06-07T08:09:10.000Z");
      (mockPrisma.viewerChannelMessage.findFirst as jest.Mock).mockImplementation(
        async (args: { orderBy: { timestamp: string } }) => ({
          timestamp: args.orderBy.timestamp === "asc" ? oldest : newest,
        })
      );

      const res = await request(app).get("/api/viewer/privacy/data-summary");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        totalMessages: 100,
        totalAggregations: 10,
        channelCount: 120,
        dateRange: { oldest: oldest.toISOString(), newest: newest.toISOString() },
      });
      // 五支查詢參數精確鎖定（經真 service；service 測試另鎖短路與 throw）
      expect(mockPrisma.viewerChannelMessage.count).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
      });
      expect(mockPrisma.viewerChannelMessageDailyAgg.count).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
      });
      expect(mockPrisma.userFollow.count).toHaveBeenCalledWith({
        where: { userId: MOCK_VIEWER.id, userType: "viewer" },
      });
      expect(mockPrisma.viewerChannelMessage.groupBy).not.toHaveBeenCalled();
      expect(mockPrisma.viewerChannelMessage.findFirst).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
        orderBy: { timestamp: "asc" },
        select: { timestamp: true },
      });
      expect(mockPrisma.viewerChannelMessage.findFirst).toHaveBeenCalledWith({
        where: { viewerId: MOCK_VIEWER.id },
        orderBy: { timestamp: "desc" },
        select: { timestamp: true },
      });
    });

    it("handles null oldest/newest messages", async () => {
      (mockPrisma.viewerChannelMessage.count as jest.Mock).mockResolvedValue(0);
      (mockPrisma.viewerChannelMessageDailyAgg.count as jest.Mock).mockResolvedValue(0);
      (mockPrisma.userFollow.count as jest.Mock).mockResolvedValue(0);
      (mockPrisma.viewerChannelMessage.findFirst as jest.Mock).mockResolvedValue(null);

      const res = await request(app).get("/api/viewer/privacy/data-summary");
      expect(res.status).toBe(200);
      // 空資料 dateRange 兩欄仍存在且為 null（|| null 不可漏，OpenAPI required）
      expect(res.body).toEqual({
        totalMessages: 0,
        totalAggregations: 0,
        channelCount: 0,
        dateRange: { oldest: null, newest: null },
      });
    });

    it("returns 401 when viewer not found", async () => {
      mockViewerNotFound();
      const res = await request(app).get("/api/viewer/privacy/data-summary");
      expect(res.status).toBe(401);
      expect(mockPrisma.viewerChannelMessage.count).not.toHaveBeenCalled();
    });

    it("returns 500 on db error", async () => {
      const dbError = new Error("fail");
      (mockPrisma.viewerChannelMessage.count as jest.Mock).mockRejectedValue(dbError);
      const res = await request(app).get("/api/viewer/privacy/data-summary");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "獲取資料統計失敗", code: "INTERNAL_ERROR" });
      expect(logger.error).toHaveBeenCalledWith("ViewerPrivacy", "獲取資料統計失敗:", dbError);
    });

    // 五支循序查詢短路——第 n 支失敗，後面的不得發出（Promise.all 化會紅；
    // invocationCallOrder 證明不了循序）。findFirst 兩支以 Once 區分 asc/desc。
    it.each([1, 2, 3, 4])("stops issuing later queries when query %i fails", async (failAt) => {
      const dbError = new Error(`fail-${failAt}`);
      const msgCount = mockPrisma.viewerChannelMessage.count as jest.Mock;
      const aggCount = mockPrisma.viewerChannelMessageDailyAgg.count as jest.Mock;
      const followCount = mockPrisma.userFollow.count as jest.Mock;
      const findFirst = mockPrisma.viewerChannelMessage.findFirst as jest.Mock;
      msgCount.mockResolvedValue(1);
      aggCount.mockResolvedValue(1);
      followCount.mockResolvedValue(1);
      findFirst.mockResolvedValue(null);
      [msgCount, aggCount, followCount, findFirst]
        [failAt - 1]!.mockReset()
        .mockRejectedValue(dbError);

      const res = await request(app).get("/api/viewer/privacy/data-summary");
      expect(res.status).toBe(500);
      expect(logger.error).toHaveBeenCalledWith("ViewerPrivacy", "獲取資料統計失敗:", dbError);
      const issued = [msgCount, aggCount, followCount, findFirst].map((m) => m.mock.calls.length);
      // 失敗支被呼叫一次，其後皆 0；findFirst 在 failAt=4 時只發 asc 一支
      expect(issued.slice(failAt)).toEqual(issued.slice(failAt).map(() => 0));
      expect(issued[failAt - 1]).toBe(1);
      if (failAt < 4) expect(findFirst).not.toHaveBeenCalled();
    });
  });
});
