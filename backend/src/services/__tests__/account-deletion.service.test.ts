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
      updateMany: jest.fn(),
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
    $executeRaw: jest.fn().mockResolvedValue(0),
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn(() => "plain-access-token"),
  encryptToken: jest.fn(),
}));

jest.mock("../../services/viewer-auth-snapshot.service", () => ({
  refreshViewerAuthSnapshot: jest.fn(),
}));

jest.mock("../../services/viewer-message.repository", () => ({
  viewerMessageRepository: { invalidateViewerLookupCache: jest.fn() },
}));

// 帳號刪除會一併刪匯出暫存目錄
jest.mock("../data-export.service", () => ({
  dataExportService: { removeExportTempDirsForJobs: jest.fn().mockResolvedValue(0) },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

// 刪帳後清 viewer/streamer tag 快取
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(1) },
}));

import * as fs from "fs";
import { fake } from "../../../test-helpers/private-access";
import { prisma } from "../../db/prisma";
import { hashLogId } from "../../utils/log-hash";
import { logger } from "../../utils/logger";
import { refreshViewerAuthSnapshot } from "../../services/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../../services/viewer-message.repository";
import { AccountDeletionService } from "../account-deletion.service";
import { dataExportService } from "../data-export.service";
import { cacheManager } from "../../utils/cache-manager";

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
    // claim pending→executing 預設成功
    (prisma.deletionRequest.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    // 請求/撤銷與稽核同交易，預設 tx 直接以 prisma 本身執行
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof prisma) => Promise<unknown>) => cb(prisma)
    );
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

    it("reactivates cancelled request with conditional update", async () => {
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
      (prisma.deletionRequest.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(createdRequest);

      const result = await service.requestDeletion(viewerId);

      expect(prisma.deletionRequest.delete).not.toHaveBeenCalled();
      expect(prisma.deletionRequest.create).not.toHaveBeenCalled();
      expect(prisma.deletionRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "dr-cancelled", status: "cancelled" },
        data: {
          status: "pending",
          requestedAt: new Date("2026-02-26T10:00:00.000Z"),
          executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
        },
      });
      // 欄位逐一鎖定：隱私政策寫明刪除帳號的稽核不含 IP 與 User-Agent，
      // 多寫欄位須先改政策文案
      expect(prisma.privacyAuditLog.create).toHaveBeenCalledWith({
        data: { viewerId, action: "deletion_requested", details: expect.any(String) },
      });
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

    it("does not create another request when previous request already executed", async () => {
      const executedRequest = {
        id: "dr-executed",
        viewerId,
        requestedAt: new Date("2026-01-01T00:00:00.000Z"),
        status: "executed",
        executionScheduledAt: new Date("2026-01-08T00:00:00.000Z"),
      };
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: executedRequest,
      });

      const result = await service.requestDeletion(viewerId);

      expect(result.success).toBe(false);
      expect(result.deletionRequest).toEqual(executedRequest);
      expect(prisma.deletionRequest.create).not.toHaveBeenCalled();
    });

    it("returns existing pending request when concurrent create hits P2002", async () => {
      const pendingRequest = {
        id: "dr-race",
        viewerId,
        requestedAt: new Date("2026-02-26T10:00:00.000Z"),
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        deletionRequest: null,
      });
      (prisma.deletionRequest.create as jest.Mock).mockRejectedValueOnce({ code: "P2002" });
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(pendingRequest);

      const result = await service.requestDeletion(viewerId);

      expect(result.success).toBe(false);
      expect(result.deletionRequest).toEqual(pendingRequest);
      expect(prisma.privacyAuditLog.create).not.toHaveBeenCalled();
    });
  });

  describe("cancelDeletion", () => {
    it("returns failure when deletion request does not exist", async () => {
      (prisma.deletionRequest.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.cancelDeletion(viewerId);

      expect(result).toEqual({ success: false, message: "找不到刪除請求" });
      expect(prisma.deletionRequest.updateMany).not.toHaveBeenCalled();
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
      expect(prisma.deletionRequest.updateMany).not.toHaveBeenCalled();
    });

    it("cancels pending request and writes audit/retention logs", async () => {
      const request = {
        id: "dr-1",
        viewerId,
        status: "pending",
        executionScheduledAt: new Date("2026-03-05T10:00:00.000Z"),
      };
      const updatedRequest = { ...request, status: "cancelled" };

      (prisma.deletionRequest.findUnique as jest.Mock)
        .mockResolvedValueOnce(request)
        .mockResolvedValueOnce(updatedRequest);
      (prisma.deletionRequest.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 });

      const result = await service.cancelDeletion(viewerId);

      expect(prisma.deletionRequest.updateMany).toHaveBeenCalledWith({
        where: { viewerId, status: "pending" },
        data: { status: "cancelled" },
      });
      expect(prisma.privacyAuditLog.create).toHaveBeenCalledWith({
        data: { viewerId, action: "deletion_cancelled", details: expect.any(String) },
      });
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

    it("cancel loses race when execution already committed", async () => {
      const request = {
        id: "dr-1",
        viewerId,
        status: "pending",
        executionScheduledAt: new Date("2026-02-20T00:00:00.000Z"),
      };
      (prisma.deletionRequest.findUnique as jest.Mock)
        .mockResolvedValueOnce(request)
        .mockResolvedValueOnce({ ...request, status: "executed" });
      (prisma.deletionRequest.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      const result = await service.cancelDeletion(viewerId);

      expect(result).toEqual({
        success: false,
        message: "無法撤銷，刪除請求狀態為: executed",
      });
      expect(prisma.privacyAuditLog.create).not.toHaveBeenCalled();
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

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        streamer: { update: jest.fn().mockResolvedValue({}) },
        channel: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findMany: jest.fn().mockResolvedValue([{ id: "c1" }]),
        },
        // 實況主側模板與訂閱快照在 tx 內刪除
        streamerSettingTemplate: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        subscriptionSnapshot: { deleteMany: jest.fn().mockResolvedValue({ count: 7 }) },
        video: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
        clip: {
          deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        cheerEvent: {
          deleteMany: jest.fn().mockResolvedValue({ count: 8 }),
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
        cheerDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 6 }) },

        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 12 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 4 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 5 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 6 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 9 }) },
        viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        // 匯出 rows 改在 tx 內用 DELETE … RETURNING 刪，
        // 不再事先讀清單（讀清單與 tx 之間完成的匯出會變孤兒）。
        $queryRaw: jest.fn(async (sql: { strings: string[] }) =>
          sql.strings.join("").includes("twitch_tokens")
            ? [{ accessToken: "enc-token" }]
            : [{ downloadPath: "/tmp/exports/a.zip" }]
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        privacyAuditLog: {
          create: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      // 拆分護航：viewer UPDATE 必須是主 tx 第一條語句，
      // 與寫入端 FOR SHARE 互斥。$queryRaw/$executeRaw 排除：預刪標記
      // tx 也走同一個 mock，會先於主 tx 被呼叫。
      const viewerUpdateOrder = (tx.viewer.update as jest.Mock).mock.invocationCallOrder[0];
      const otherTxMocks = [
        tx.streamer.update,
        tx.channel.findMany,
        tx.channel.updateMany,
        tx.cheerEvent.deleteMany,
        tx.cheerEvent.updateMany,
        tx.clip.deleteMany,
        tx.clip.updateMany,
        tx.viewerChannelMessage.deleteMany,
        tx.userFollow.deleteMany,
        tx.viewerDashboardLayout.deleteMany,
        tx.viewerPrivacyConsent.delete,
        tx.privacyAuditLog.create,
        tx.deletionRequest.updateMany,
      ];
      for (const mock of otherTxMocks) {
        expect(viewerUpdateOrder).toBeLessThan((mock as jest.Mock).mock.invocationCallOrder[0]!);
      }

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
      // Streamer 列一起匿名化（本名清掉），頻道改外部
      expect(tx.streamer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "streamer-1" },
          data: {
            twitchUserId: "DELETED_USER_12345678",
            displayName: "已刪除用戶",
            avatarUrl: null,
          },
        })
      );
      // 死欄位/死表已移除，刪帳 raw SQL 不再 scrub 它們
      const executeSql = (tx.$executeRaw as jest.Mock).mock.calls
        .map((call: unknown[]) => {
          const arg = call[0] as { strings?: string[] };
          return arg.strings?.join("?") ?? "";
        })
        .join("\n");
      expect(executeSql).not.toContain("email");
      expect(executeSql).not.toContain("channel_daily_stats");
      expect(executeSql).not.toContain("cheer_events SET message");
      // source 一併改 external，否則 cleanup 永遠不會停用
      expect(tx.channel.updateMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
        data: { streamerId: null, source: "external" },
      });
      // streamer 列只匿名化不刪，不會 cascade，必須明確刪除
      expect(tx.streamerSettingTemplate.deleteMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
      });
      // 自己頻道 cheer 全刪、別人頻道的以原 twitchUserId 匿名化
      expect(tx.cheerEvent.deleteMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
      });
      expect(tx.cheerDailyAgg.deleteMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
      });
      expect(tx.cheerEvent.updateMany).toHaveBeenCalledWith({
        where: { twitchUserId: "twitch-123" },
        data: { twitchUserId: null, userName: null, isAnonymous: true },
      });
      expect(tx.subscriptionSnapshot.deleteMany).toHaveBeenCalledWith({
        where: { streamerId: "streamer-1" },
      });
      // Token 在 tx 內 DELETE … RETURNING，commit 後才向 Twitch 撤銷
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          strings: expect.arrayContaining([expect.stringContaining('DELETE FROM "twitch_tokens"')]),
          values: [viewerId, "streamer-1"],
        })
      );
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
      // 清除標記隨刪帳一併刪除（cascade 不觸發）
      expect(tx.viewerMessageClearMarker.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      // tx 內 DELETE … RETURNING，一次刪 rows 並拿回路徑。
      expect(tx.$queryRaw).toHaveBeenCalledTimes(3); // 含標記 tx 鎖列
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          strings: expect.arrayContaining([expect.stringContaining('DELETE FROM "export_jobs"')]),
          values: [viewerId],
        })
      );
      expect(tx.viewerDashboardLayout.deleteMany).toHaveBeenCalledWith({ where: { viewerId } });
      expect(tx.viewerPrivacyConsent.delete).toHaveBeenCalledWith({ where: { viewerId } });
      // 少了 viewerId 會清掉所有人的稽核 IP 與 User-Agent，不可逆
      expect(tx.privacyAuditLog.updateMany).toHaveBeenCalledWith({
        where: { viewerId },
        data: { ipAddress: null, userAgent: null },
      });
      // tx 外先 claim executing，tx 內標記 executed
      expect(prisma.deletionRequest.updateMany).toHaveBeenCalledWith({
        where: {
          viewerId,
          executionScheduledAt: { lte: new Date("2026-02-26T10:00:00.000Z") },
          OR: [
            { status: "pending" },
            {
              status: "executing",
              executionStartedAt: { lt: new Date("2026-02-26T09:30:00.000Z") },
            },
            { status: "executing", executionStartedAt: null },
          ],
        },
        data: { status: "executing", executionStartedAt: new Date("2026-02-26T10:00:00.000Z") },
      });
      expect(tx.deletionRequest.updateMany).toHaveBeenCalledWith({
        where: { viewerId, status: "executing" },
        data: { status: "executed" },
      });
      expect(tx.privacyAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ viewerId, action: "account_deleted" }),
        })
      );
      // 匯出 ZIP 在 commit 後才 unlink；舊 twitchUserId 的快取失效
      expect(fs.promises.unlink).toHaveBeenCalledWith("/tmp/exports/a.zip");
      expect((refreshViewerAuthSnapshot as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (fs.promises.unlink as jest.Mock).mock.invocationCallOrder[0]!
      );
      expect(viewerMessageRepository.invalidateViewerLookupCache).toHaveBeenCalledWith(
        "twitch-123"
      );
      // 個人統計快取一併失效（viewer + streamer tag）
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith(`viewer:${viewerId}`);
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("streamer:streamer-1");
      // 他人摘要列 scrub 後失效列表快取，且 tx 內有 scrub UPDATE
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:channels");
      expect(tx.$executeRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          strings: expect.arrayContaining([
            expect.stringContaining("UPDATE viewer_channel_summary"),
          ]),
        })
      );
      // 匿名化後同步刪除 by-id、numeric、舊/匿名 twitch key
      expect(refreshViewerAuthSnapshot).toHaveBeenCalledWith(viewerId, [
        "twitch-123",
        "DELETED_USER_12345678",
      ]);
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
          settingTemplates: 2,
          subscriptionSnapshots: 7,
          videos: 3,
          clips: 4,
          cheerEvents: 8,
          cheerDailyAggs: 6,
          anonymizedCheers: 2,
          streamerAnonymized: true,
        },
      });
    });

    it("tolerates missing consent record and still succeeds", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        clip: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        cheerEvent: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cheerDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(1),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockRejectedValue(new Error("missing consent")) },
        deletionRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        privacyAuditLog: {
          create: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      (prisma.$transaction as jest.Mock).mockImplementation(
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
          settingTemplates: 0,
          subscriptionSnapshots: 0,
          videos: 0,
          clips: 0,
          cheerEvents: 0,
          cheerDailyAggs: 0,
          anonymizedCheers: 0,
          streamerAnonymized: false,
        },
      });
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });

    it("rolls back and does not revoke tokens when cancellation wins", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);
      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        clip: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        cheerEvent: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cheerDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn(async (sql: { strings: string[] }) =>
          sql.strings.join("").includes("twitch_tokens") ? [{ accessToken: "enc-token" }] : []
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        privacyAuditLog: {
          create: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(result).toEqual({ success: false, message: "刪除請求已撤銷或尚未到期" });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(fs.promises.unlink).not.toHaveBeenCalled();
      expect(refreshViewerAuthSnapshot).not.toHaveBeenCalled();
    });

    it("propagates transaction failures for rollback handling", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const tx = {
        viewer: { update: jest.fn().mockRejectedValue(new Error("update failed")) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(1),
      };

      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      await expect(service.executeAnonymization(viewerId)).rejects.toThrow("update failed");
      expect(logger.info).not.toHaveBeenCalled();
      // transaction 失敗時不 unlink 匯出檔案（rows 還在，下次可重試）
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });
    it("unlinks export files returned by the in-transaction DELETE … RETURNING, including jobs completed after deletion started", async () => {
      // 舊做法在 tx 外先讀清單，一個在讀清單與 tx 之間才
      // 完成的匯出（讀的時候 downloadPath 還是 null）會變孤兒；tx 內
      // DELETE … RETURNING 會等它的 row lock、重新評估後刪掉最新版本，
      // 回傳的路徑包含它。
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);

      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        clip: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        cheerEvent: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cheerDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn(async (sql: { strings: string[] }) =>
          sql.strings.join("").includes("twitch_tokens")
            ? []
            : [
                { id: "job-late", downloadPath: "/tmp/exports/late.zip" },
                { id: "job-killed", downloadPath: null },
              ]
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        privacyAuditLog: {
          create: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(prisma.exportJob.findMany).not.toHaveBeenCalled();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(3); // 含標記 tx 鎖列
      expect(fs.promises.unlink).toHaveBeenCalledTimes(1);
      expect(fs.promises.unlink).toHaveBeenCalledWith("/tmp/exports/late.zip");
      expect(result.deletedCounts).toEqual(
        expect.objectContaining({ exportJobs: 2, exportFilesDeleted: 1 })
      );
      // RETURNING 帶回 id，commit 後清掉對應的匯出暫存目錄
      //（含中途被 kill、沒有 downloadPath 的 job）。
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          strings: expect.arrayContaining([
            expect.stringContaining('RETURNING "id", "downloadPath"'),
          ]),
        })
      );
      expect(dataExportService.removeExportTempDirsForJobs).toHaveBeenCalledWith([
        "job-late",
        "job-killed",
      ]);
    });

    it("does not fail the deletion when temp directory cleanup throws", async () => {
      (prisma.viewer.findUnique as jest.Mock).mockResolvedValueOnce({
        id: viewerId,
        isAnonymized: false,
        twitchUserId: "twitch-123",
      });
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValueOnce(null);
      (dataExportService.removeExportTempDirsForJobs as jest.Mock).mockRejectedValueOnce(
        new Error("rm failed")
      );
      const tx = {
        viewer: { update: jest.fn().mockResolvedValue({}) },
        viewerChannelMessage: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelMessageDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelDailyStat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelLifetimeStats: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerChannelSummary: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        extensionHeartbeatDedup: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerMessageClearMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        clip: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        cheerEvent: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cheerDailyAgg: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: jest.fn(async (sql: { strings: string[] }) =>
          sql.strings.join("").includes("twitch_tokens")
            ? []
            : [{ id: "job-1", downloadPath: null }]
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        viewerDashboardLayout: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        viewerPrivacyConsent: { delete: jest.fn().mockResolvedValue({ viewerId }) },
        deletionRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        privacyAuditLog: {
          create: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)
      );

      const result = await service.executeAnonymization(viewerId);

      expect(result.success).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(
        "AccountDeletion",
        "刪除匯出暫存目錄失敗",
        expect.any(Error)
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
          executionScheduledAt: { lte: new Date("2026-02-26T10:00:00.000Z") },
          OR: [
            { status: "pending" },
            {
              status: "executing",
              executionStartedAt: { lt: new Date("2026-02-26T09:30:00.000Z") },
            },
            { status: "executing", executionStartedAt: null },
          ],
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

      jest
        .spyOn(service, "getPendingDeletions")
        .mockResolvedValueOnce(
          fake<Awaited<ReturnType<typeof service.getPendingDeletions>>>(pending)
        );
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
        // viewerId 以短 hash 記錄
        `匿名化失敗 (viewer=${hashLogId("viewer-2")}): already anonymized`
      );
    });
  });
});
