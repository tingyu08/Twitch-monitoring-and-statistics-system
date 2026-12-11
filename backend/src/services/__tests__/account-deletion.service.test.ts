jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomUUID: jest.fn(() => "12345678-1234-1234-1234-123456789abc"),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    viewer: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    streamer: {
      findUnique: jest.fn(),
    },
    twitchToken: {
      findMany: jest.fn(),
    },
    exportJob: {
      findMany: jest.fn(),
    },
    deletionRequest: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    privacyAuditLog: {
      create: jest.fn(),
    },
    dataRetentionLog: {
      create: jest.fn(),
    },
    viewerChannelMessage: {
      deleteMany: jest.fn(),
    },
    viewerDashboardLayout: {
      deleteMany: jest.fn(),
    },
    viewerPrivacyConsent: {
      delete: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn(() => "plain-access-token"),
  encryptToken: jest.fn(),
}));

jest.mock("../../modules/viewer/viewer-auth-snapshot.service", () => ({
  invalidateViewerAuthSnapshot: jest.fn(),
  refreshViewerAuthSnapshot: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../modules/viewer/viewer-message.repository", () => ({
  viewerMessageRepository: { invalidateViewerLookupCache: jest.fn() },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn(),
  },
}));

import * as fs from "fs";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import {
  invalidateViewerAuthSnapshot,
  refreshViewerAuthSnapshot,
} from "../../modules/viewer/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../../modules/viewer/viewer-message.repository";
import { AccountDeletionService } from "../account-deletion.service";

describe("AccountDeletionService", () => {
  const viewerId = "viewer-1";
  let service: AccountDeletionService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-02-26T10:00:00.000Z"));
    process.env.TWITCH_CLIENT_ID = "test-client-id";
    global.fetch = jest.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    jest.spyOn(fs.promises, "unlink").mockResolvedValue(undefined as unknown as void);
    service = new AccountDeletionService();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.TWITCH_CLIENT_ID;
  });

  describe("requestDeletion", () => {
    it("returns failure when viewer does not exist", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.requestDeletion(viewerId);

      expect(result).toEqual({
        success: false,
        message: "找不到觀眾記錄",
      });
      expect(prisma.deletionRequest.create).not.toHaveBeenCalled();
    });

    it("returns existing pending request without creating another", async () => {
      const pendingRequest = {
        id: "dr-1",
        viewerId,
        requestedAt: new Date("2026-02-20T00:00:00.000Z"),
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: pendingRequest,
      });

      const result = await service.requestDeletion(viewerId);

      expect(result).toEqual({
        success: false,
        message: "已有待處理的刪除請求",
        deletionRequest: pendingRequest,
        scheduledAt: pendingRequest.executionScheduledAt,
      });
      expect(prisma.deletionRequest.delete).not.toHaveBeenCalled();
      expect(prisma.deletionRequest.create).not.toHaveBeenCalled();
    });

    it("creates a new request when no previous request exists", async () => {
      const createdRequest = {
        id: "dr-new",
        viewerId,
        requestedAt: new Date("2026-02-26T10:00:00.000Z"),
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: null,
      });
      (prisma.deletionRequest.create as jest.Mock).mockResolvedValueOnce(createdRequest);

      const result = await service.requestDeletion(viewerId);

      expect(prisma.deletionRequest.delete).not.toHaveBeenCalled();
      expect(prisma.deletionRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            viewerId,
            status: "pending",
          }),
        })
      );
      expect(result.success).toBe(true);
      expect(result.deletionRequest).toEqual(createdRequest);
    });

    it("deletes cancelled request and creates a new pending request", async () => {
      const cancelledRequest = {
        id: "dr-cancelled",
        viewerId,
        requestedAt: new Date("2026-02-01T00:00:00.000Z"),
        status: "cancelled",
        executionScheduledAt: new Date("2026-02-08T00:00:00.000Z"),
      };
      const createdRequest = {
        id: "dr-new",
        viewerId,
        requestedAt: new Date("2026-02-26T10:00:00.000Z"),
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: cancelledRequest,
      });
      (prisma.deletionRequest.create as jest.Mock).mockResolvedValueOnce(createdRequest);

      const result = await service.requestDeletion(viewerId);

      expect(prisma.deletionRequest.delete).toHaveBeenCalledWith({
        where: { id: "dr-cancelled" },
      });
      expect(prisma.deletionRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            viewerId,
            status: "pending",
            executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
          }),
        })
      );
      expect(prisma.privacyAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ viewerId, action: "deletion_requested" }),
        })
      );
      expect(prisma.dataRetentionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            viewerId,
            action: "user_delete",
            reason: "使用者請求刪除帳號",
          }),
        })
      );
      expect(result.success).toBe(true);
      expect(result.deletionRequest).toEqual(createdRequest);
      expect(result.scheduledAt).toEqual(new Date("2026-03-05T10:00:00.000Z"));
    });

    it("creates new request when previous request is non-pending and non-cancelled", async () => {
      const executedRequest = {
        id: "dr-executed",
        viewerId,
        requestedAt: new Date("2026-01-01T00:00:00.000Z"),
        status: "executed",
        executionScheduledAt: new Date("2026-01-08T00:00:00.000Z"),
      };
      const createdRequest = {
        id: "dr-retry",
        viewerId,
        requestedAt: new Date("2026-02-26T10:00:00.000Z"),
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };

      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: executedRequest,
      });
      (prisma.deletionRequest.create as jest.Mock).mockResolvedValueOnce(createdRequest);

      const result = await service.requestDeletion(viewerId);

      expect(prisma.deletionRequest.delete).not.toHaveBeenCalled();
      expect(prisma.deletionRequest.create).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(result.deletionRequest).toEqual(createdRequest);
    });
  });

  describe("cancelDeletion", () => {
    it("returns failure when deletion request does not exist", async () => {
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.cancelDeletion(viewerId);

      expect(result).toEqual({ success: false, message: "找不到刪除請求" });
      expect(prisma.deletionRequest.update).not.toHaveBeenCalled();
    });

    it("returns failure for non-pending request", async () => {
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce({
        id: "dr-1",
        viewerId,
        status: "executed",
        executionScheduledAt: new Date("2026-02-20T00:00:00.000Z"),
      });

      const result = await service.cancelDeletion(viewerId);

      expect(result).toEqual({
        success: false,
        message: "無法撤銷，刪除請求狀態為: executed",
      });
      expect(prisma.deletionRequest.update).not.toHaveBeenCalled();
    });

    it("cancels pending request and writes audit/retention logs", async () => {
      const request = {
        id: "dr-1",
        viewerId,
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };
      const updatedRequest = { ...request, status: "cancelled" };

      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(request);
      (prisma.deletionRequest.update as jest.Mock).mockResolvedValueOnce(updatedRequest);

      const result = await service.cancelDeletion(viewerId);

      expect(prisma.deletionRequest.update).toHaveBeenCalledWith({
        where: { viewerId },
        data: { status: "cancelled" },
      });
      expect(prisma.privacyAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ viewerId, action: "deletion_cancelled" }),
        })
      );
      expect(prisma.dataRetentionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ viewerId, action: "user_cancel" }),
        })
      );
      expect(result).toEqual({
        success: true,
        message: "刪除請求已撤銷",
        deletionRequest: updatedRequest,
      });
    });
  });

  describe("executeAnonymization", () => {
    it("returns failure when viewer does not exist", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.executeAnonymization(viewerId);

      expect(result).toEqual({ success: false, message: "找不到觀眾記錄" });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("returns failure when viewer is already anonymized", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: true,
      });

      const result = await service.executeAnonymization(viewerId);

      expect(result).toEqual({ success: false, message: "此帳號已被匿名化" });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("runs full deletion orchestration in a single transaction", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce({ id: "streamer-1" });
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValueOnce([
        { accessToken: "enc-token" },
      ]);

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        streamer: { update: jest.fn().mockResolvedValue({}) },
        channel: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        twitchToken: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 12 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 4 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 5 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 6 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 9 }) },
        // 第 3 輪審查 M9：匯出 rows 改在 tx 內用 DELETE … RETURNING 刪，
        // 不再事先讀清單（讀清單與 tx 之間完成的匯出會變孤兒）。
        $queryRaw: jest
          .fn()
          .mockResolvedValue([{ downloadPath: "/tmp/exports/a.zip" }]),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { update: jest.fn().mockResolvedValue({}) },
        privacyAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };

      (prisma.$transaction as jest.Mock).mockImplementationOnce(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(tx.viewer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: viewerId },
          data: expect.objectContaining({
            twitchUserId: "DELETED_USER_12345678",
            displayName: "已刪除用戶",
            avatarUrl: null,
            isAnonymized: true,
            tokenVersion: { increment: 1 },
            consentedAt: null,
            consentVersion: null,
            collectionPaused: false,
          }),
        })
      );
      // Streamer 列一起匿名化（email、本名都清掉），頻道改為外部頻道
      expect(tx.streamer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "streamer-1" },
          data: expect.objectContaining({
            twitchUserId: "DELETED_USER_12345678",
            displayName: "已刪除用戶",
            avatarUrl: null,
            email: null,
          }),
        })
      );
      expect(tx.channel.updateMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
        data: { streamerId: null },
      });
      // Token 同時帶 viewerId 與 streamerId，刪 viewer 一定連 streamer 的 token 一併撤銷
      expect(tx.twitchToken.deleteMany).toHaveBeenCalledWith({
        where: { OR: [{ viewerId }, { streamerId: "streamer-1" }] },
      });
      expect(global.fetch).toHaveBeenCalledWith(
        "https://id.twitch.tv/oauth2/revoke",
        expect.objectContaining({ method: "POST" })
      );
      expect(tx.viewerChannelMessage.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.viewerChannelMessageDailyAgg.deleteMany).toHaveBeenCalledWith({
        where: { viewerId },
      });
      expect(tx.viewerChannelDailyStat.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.viewerChannelLifetimeStats.deleteMany).toHaveBeenCalledWith({
        where: { viewerId },
      });
      expect(tx.viewerChannelSummary.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.userFollow.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { userId: viewerId, userType: "viewer" },
            { userId: "streamer-1", userType: "streamer" },
          ],
        },
      });
      expect(tx.extensionHeartbeatDedup.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      // 第 3 輪審查 M9：tx 內 DELETE … RETURNING，一次刪 rows 並拿回路徑。
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          strings: expect.arrayContaining([
            expect.stringContaining('DELETE FROM "export_jobs"'),
          ]),
          values: [viewerId],
        })
      );
      expect(tx.viewerDashboardLayout.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.viewerPrivacyConsent.delete).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.deletionRequest.update).toHaveBeenCalledWith({
        where: { viewerId },
        data: { status: "executed" },
      });
      expect(tx.privacyAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ viewerId, action: "account_deleted" }),
        })
      );
      // 匯出 ZIP 在 commit 後才 unlink；舊 twitchUserId 的快取失效
      expect(fs.promises.unlink).toHaveBeenCalledWith("/tmp/exports/a.zip");
      expect(viewerMessageRepository.invalidateViewerLookupCache).toHaveBeenCalledWith(
        "twitch-123"
      );
      // 第 5 輪 AP：匿名化後 refresh 新 snapshot，舊 twitchUserId 的 key 另行失效
      expect(refreshViewerAuthSnapshot).toHaveBeenCalledWith(viewerId);
      expect(invalidateViewerAuthSnapshot).toHaveBeenCalledWith(undefined, "twitch-123");
      expect(logger.info).toHaveBeenCalledWith(
        "AccountDeletion",
        expect.stringContaining("已匿名化")
      );
      expect(result).toEqual({
        success: true,
        message: "帳號已成功匿名化",
        deletedCounts: {
          messages: 12,
          dashboardLayouts: 3,
          privacyConsent: true,
          tokens: 1,
          dailyStats: 5,
          lifetimeStats: 2,
          summaries: 2,
          messageAggs: 4,
          follows: 6,
          heartbeatDedups: 9,
          exportJobs: 1,
          exportFilesDeleted: 1,
          streamerAnonymized: true,
        },
      });
    });

    it("tolerates optional record failures and still succeeds", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValueOnce([]);

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        twitchToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockRejectedValue(new Error("missing consent")) },
        deletionRequest: { update: jest.fn().mockRejectedValue(new Error("missing request")) },
        privacyAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };

      (prisma.$transaction as jest.Mock).mockImplementationOnce(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(result).toEqual({
        success: true,
        message: "帳號已成功匿名化",
        deletedCounts: {
          messages: 2,
          dashboardLayouts: 1,
          privacyConsent: false,
          tokens: 0,
          dailyStats: 0,
          lifetimeStats: 0,
          summaries: 0,
          messageAggs: 0,
          follows: 0,
          heartbeatDedups: 0,
          exportJobs: 0,
          exportFilesDeleted: 0,
          streamerAnonymized: false,
        },
      });
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });

    it("propagates transaction failures for rollback handling", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValueOnce([]);

      const tx = {
        viewer: { update: jest.fn().mockRejectedValue(new Error("update failed")) },
      };

      (prisma.$transaction as jest.Mock).mockImplementationOnce(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      await expect(service.executeAnonymization(viewerId)).rejects.toThrow("update failed");
      expect(logger.info).not.toHaveBeenCalled();
      // transaction 失敗時不 unlink 匯出檔案（rows 還在，下次可重試）
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });
    it("unlinks export files returned by the in-transaction DELETE … RETURNING, including jobs completed after deletion started", async () => {
      // 第 3 輪審查 M9：舊做法在 tx 外先讀清單，一個在讀清單與 tx 之間才
      // 完成的匯出（讀的時候 downloadPath 還是 null）會變孤兒；tx 內
      // DELETE … RETURNING 會等它的 row lock、重新評估後刪掉最新版本，
      // 回傳的路徑包含它。
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValueOnce([]);

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        twitchToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn().mockResolvedValue([
          { downloadPath: "/tmp/exports/late.zip" },
          { downloadPath: null },
        ]),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { update: jest.fn().mockResolvedValue({}) },
        privacyAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };

      (prisma.$transaction as jest.Mock).mockImplementationOnce(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(prisma.exportJob.findMany).not.toHaveBeenCalled();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(fs.promises.unlink).toHaveBeenCalledTimes(1);
      expect(fs.promises.unlink).toHaveBeenCalledWith("/tmp/exports/late.zip");
      expect(result.deletedCounts).toEqual(
        expect.objectContaining({ exportJobs: 2, exportFilesDeleted: 1 })
      );
    });
  });

  describe("status and pending lookups", () => {
    it("getDeletionStatus proxies prisma findUnique", async () => {
      const request = { id: "dr-1", viewerId, status: "pending" };
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(request);

      const result = await service.getDeletionStatus(viewerId);

      expect(result).toEqual(request);
      expect(prisma.deletionRequest.findUnique).toHaveBeenCalledWith({ where: { viewerId } });
    });

    it("getPendingDeletions queries pending requests due by now", async () => {
      const pending = [{ id: "dr-1", viewerId, status: "pending" }];
      (prisma.deletionRequest.findMany as jest.Mock).mockResolvedValueOnce(pending);

      const result = await service.getPendingDeletions();

      expect(result).toEqual(pending);
      expect(prisma.deletionRequest.findMany).toHaveBeenCalledWith({
        where: {
          status: "pending",
          executionScheduledAt: { lte: new Date("2026-02-26T10:00:00.000Z") },
        },
      });
    });
  });

  describe("executeExpiredDeletions", () => {
    it("tracks success/failure and reports errors for rejected and failed results", async () => {
      const pending = [
        { id: "dr-1", viewerId: "viewer-1" },
        { id: "dr-2", viewerId: "viewer-2" },
        { id: "dr-3", viewerId: "viewer-3" },
      ];

      jest.spyOn(service, "getPendingDeletions").mockResolvedValueOnce(pending as any);
      jest
        .spyOn(service, "executeAnonymization")
        .mockResolvedValueOnce({ success: true, message: "ok" })
        .mockResolvedValueOnce({ success: false, message: "already anonymized" })
        .mockRejectedValueOnce(new Error("db timeout"));

      const result = await service.executeExpiredDeletions();

      expect(result).toEqual({ processed: 3, success: 1, failed: 2 });
      expect(logger.error).toHaveBeenCalledWith(
        "AccountDeletion",
        "匿名化失敗 (batch rejected)",
        expect.any(Error)
      );
      expect(logger.error).toHaveBeenCalledWith(
        "AccountDeletion",
        "匿名化失敗 (viewerId: viewer-2): already anonymized"
      );
    });
  });
});
