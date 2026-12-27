describe("viewer.routes wiring", () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it("registers all viewer routes with middleware and handlers", () => {
    jest.isolateModules(() => {
      const post = jest.fn();
      const get = jest.fn();
      const put = jest.fn();
      const patch = jest.fn();
      const del = jest.fn();
      const param = jest.fn();
      const routerMock = { post, get, put, patch, delete: del, param };

      const authMiddleware = jest.fn();
      const requireAuth = jest.fn(() => authMiddleware);

      const consentSchema = { name: "consentSchema" };
      const updatePrivacySettingsSchema = { name: "updatePrivacySettingsSchema" };
      const clearChannelMessagesSchema = { name: "clearChannelMessagesSchema" };
      const clearAllMessagesSchema = { name: "clearAllMessagesSchema" };
      const updateConsentSettingsSchema = { name: "updateConsentSettingsSchema" };
      const requestExportSchema = { name: "requestExportSchema" };
      const deleteAccountSchema = { name: "deleteAccountSchema" };
      const cancelDeletionSchema = { name: "cancelDeletionSchema" };
      const saveDashboardLayoutSchema = { name: "saveDashboardLayoutSchema" };
      const listenChannelsSchema = { name: "listenChannelsSchema" };
      const acceptAllConsentSchema = { name: "acceptAllConsentSchema" };
      const getDashboardLayoutSchema = { name: "getDashboardLayoutSchema" };
      const deleteDashboardLayoutSchema = { name: "deleteDashboardLayoutSchema" };
      const channelStatsQuerySchema = { name: "channelStatsQuerySchema" };
      const messageStatsQuerySchema = { name: "messageStatsQuerySchema" };
      const channelsQuerySchema = { name: "channelsQuerySchema" };

      const validateRequest = jest.fn((schema: unknown) => ({ schema }));
      const noCache = { name: "noCache" };

      const viewerController = {
        consent: jest.fn(),
        getChannelStats: jest.fn(),
        getChannelDetailAll: jest.fn(),
        getChannels: jest.fn(),
      };

      const messageStatsController = {
        getMessageStats: jest.fn(),
      };

      const privacyController = {
        getPrivacySettings: function getPrivacySettings() {
          return undefined;
        },
        updatePrivacySettings: function updatePrivacySettings() {
          return undefined;
        },
        getDataSummary: function getDataSummary() {
          return undefined;
        },
        clearAllMessages: function clearAllMessages() {
          return undefined;
        },
        clearChannelMessages: function clearChannelMessages() {
          return undefined;
        },
        getConsentSettings: function getConsentSettings() {
          return undefined;
        },
        updateConsentSettings: function updateConsentSettings() {
          return undefined;
        },
        acceptAllConsent: function acceptAllConsent() {
          return undefined;
        },
        requestExport: function requestExport() {
          return undefined;
        },
        getExportStatus: function getExportStatus() {
          return undefined;
        },
        downloadExport: function downloadExport() {
          return undefined;
        },
        requestDeleteAccount: function requestDeleteAccount() {
          return undefined;
        },
        cancelDeletion: function cancelDeletion() {
          return undefined;
        },
        getDeletionStatus: function getDeletionStatus() {
          return undefined;
        },
      };

      const lifetimeStatsController = {
        getLifetimeStats: jest.fn(),
      };

      const layoutController = {
        saveLayout: jest.fn(),
        getLayout: jest.fn(),
        resetLayout: jest.fn(),
      };

      jest.doMock("express", () => ({
        Router: jest.fn(() => routerMock),
      }));
      jest.doMock("../../auth/auth.middleware", () => ({ requireAuth }));
      jest.doMock("../../../middlewares/validate.middleware", () => ({ validateRequest }));
      jest.doMock("../viewer.schema", () => ({
        consentSchema,
        updatePrivacySettingsSchema,
        clearChannelMessagesSchema,
        clearAllMessagesSchema,
        updateConsentSettingsSchema,
        requestExportSchema,
        deleteAccountSchema,
        cancelDeletionSchema,
        saveDashboardLayoutSchema,
        getDashboardLayoutSchema,
        deleteDashboardLayoutSchema,
        channelStatsQuerySchema,
        messageStatsQuerySchema,
        channelsQuerySchema,
        listenChannelsSchema,
        acceptAllConsentSchema,
      }));
      jest.doMock("../viewer.controller", () => ({
        ViewerController: jest.fn(() => viewerController),
      }));
      jest.doMock("../viewer-message-stats.controller", () => ({
        ViewerMessageStatsController: jest.fn(() => messageStatsController),
      }));
      jest.doMock("../viewer-privacy.controller", () => ({
        ViewerPrivacyController: jest.fn(() => privacyController),
      }));
      jest.doMock("../viewer-lifetime-stats.controller", () => ({
        viewerLifetimeStatsController: lifetimeStatsController,
      }));
      jest.doMock("../dashboard-layout.controller", () => ({
        dashboardLayoutController: layoutController,
      }));
      jest.doMock("../../../middlewares/cache-control.middleware", () => ({
        noCache,
      }));
      jest.doMock("../../../services/chat-listener-manager", () => ({
        chatListenerManager: { requestListen: jest.fn() },
      }));
      jest.doMock("../../../utils/logger", () => ({
        logger: { error: jest.fn() },
      }));
      // listen-channels.service.ts (imported by viewer.routes for /listen-channels) imports
      // prisma; without this mock the real db/prisma.ts loads and calls logger.info at
      // module load (prisma.ts).
      jest.doMock("../../../db/prisma", () => ({
        prisma: { userFollow: { findMany: jest.fn() } },
      }));

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { viewerApiRoutes } = require("../viewer.routes");

      expect(viewerApiRoutes).toBe(routerMock);
      // :channelId 統一格式驗證
      expect(param).toHaveBeenCalledWith("channelId", expect.any(Function));
      expect(requireAuth).toHaveBeenCalledTimes(24);
      expect(requireAuth).toHaveBeenNthCalledWith(1, ["viewer"]);

      expect(post).toHaveBeenCalledTimes(7);
      expect(get).toHaveBeenCalledTimes(12);
      expect(put).toHaveBeenCalledTimes(1);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledTimes(3);

      expect(post.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        "/consent",
        "/pref/opt-all",
        "/privacy/export",
        "/privacy/delete-account",
        "/privacy/cancel-deletion",
        "/dashboard-layout",
        "/listen-channels",
      ]);

      expect(get.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        "/stats/:channelId",
        "/channel-detail/:channelId",
        "/:viewerId/channels/:channelId/message-stats",
        "/channels",
        "/privacy/settings",
        "/privacy/data-summary",
        "/pref/status",
        "/privacy/export/:jobId",
        "/privacy/export/:jobId/download",
        "/privacy/deletion-status",
        "/:viewerId/channels/:channelId/lifetime-stats",
        "/dashboard-layout/:channelId",
      ]);

      expect(put).toHaveBeenCalledWith(
        "/privacy/settings",
        authMiddleware,
        { schema: updatePrivacySettingsSchema },
        noCache,
        expect.any(Function)
      );

      expect(patch).toHaveBeenCalledWith(
        "/pref/status",
        authMiddleware,
        { schema: updateConsentSettingsSchema },
        expect.any(Function)
      );

      expect(del.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        "/privacy/messages",
        "/privacy/messages/:channelId",
        "/dashboard-layout/:channelId",
      ]);

      expect(post).toHaveBeenCalledWith(
        "/consent",
        authMiddleware,
        { schema: consentSchema },
        viewerController.consent
      );
      // 讀取端點 strict query，驗證在 noCache 後（400 帶 no-store）
      expect(get).toHaveBeenCalledWith(
        "/stats/:channelId",
        authMiddleware,
        noCache,
        { schema: channelStatsQuerySchema },
        viewerController.getChannelStats
      );
      expect(get).toHaveBeenCalledWith(
        "/channel-detail/:channelId",
        authMiddleware,
        noCache,
        { schema: channelStatsQuerySchema },
        viewerController.getChannelDetailAll
      );
      expect(get).toHaveBeenCalledWith(
        "/:viewerId/channels/:channelId/message-stats",
        authMiddleware,
        noCache,
        { schema: messageStatsQuerySchema },
        messageStatsController.getMessageStats
      );
      // dashboard-layout DELETE 與 GET 拆 schema（query+body strict）
      expect(del).toHaveBeenCalledWith(
        "/dashboard-layout/:channelId",
        authMiddleware,
        { schema: deleteDashboardLayoutSchema },
        layoutController.resetLayout
      );
      // /channels 先過專屬 viewerChannelsLimiter
      expect(get).toHaveBeenCalledWith(
        "/channels",
        expect.any(Function),
        authMiddleware,
        { schema: channelsQuerySchema },
        noCache,
        viewerController.getChannels
      );

      // 私人 GET 端點皆須掛 noCache
      for (const path of ["/pref/status", "/privacy/deletion-status"]) {
        expect(get).toHaveBeenCalledWith(path, authMiddleware, noCache, expect.any(Function));
      }
      expect(get).toHaveBeenCalledWith(
        "/:viewerId/channels/:channelId/lifetime-stats",
        authMiddleware,
        noCache,
        lifetimeStatsController.getLifetimeStats
      );
      expect(get).toHaveBeenCalledWith(
        "/dashboard-layout/:channelId",
        authMiddleware,
        noCache,
        { schema: getDashboardLayoutSchema },
        layoutController.getLayout
      );

      expect(post).toHaveBeenCalledWith(
        "/privacy/export",
        authMiddleware,
        { schema: requestExportSchema },
        expect.any(Function)
      );
      expect(post).toHaveBeenCalledWith(
        "/privacy/delete-account",
        authMiddleware,
        { schema: deleteAccountSchema },
        expect.any(Function)
      );
      // cancel-deletion 原本無驗證，掛上 strict 空 query/body schema
      expect(post).toHaveBeenCalledWith(
        "/privacy/cancel-deletion",
        authMiddleware,
        { schema: cancelDeletionSchema },
        expect.any(Function)
      );
      expect(post).toHaveBeenCalledWith(
        "/dashboard-layout",
        authMiddleware,
        { schema: saveDashboardLayoutSchema },
        layoutController.saveLayout
      );
      expect(post).toHaveBeenCalledWith(
        "/listen-channels",
        authMiddleware,
        { schema: listenChannelsSchema },
        expect.any(Function)
      );
      // 清全部訊息掛尾斜線 guard + strict 空 query/body 驗證，
      // 帶 channelId 想清單一頻道的誤用直接 400，不刪光全部
      expect(del).toHaveBeenCalledWith(
        "/privacy/messages",
        authMiddleware,
        expect.any(Function),
        { schema: clearAllMessagesSchema },
        expect.any(Function)
      );
      // opt-all 掛 strict 空 body 驗證，帶欄位想全關的呼叫直接 400
      expect(post).toHaveBeenCalledWith(
        "/pref/opt-all",
        authMiddleware,
        { schema: acceptAllConsentSchema },
        expect.any(Function)
      );

      const getPrivacySettingsRoute = get.mock.calls.find(
        (call: unknown[]) => call[0] === "/privacy/settings"
      ) as unknown[];
      const updatePrivacySettingsRoute = put.mock.calls.find(
        (call: unknown[]) => call[0] === "/privacy/settings"
      ) as unknown[];

      expect((getPrivacySettingsRoute[3] as (...args: never[]) => unknown).name).toBe(
        "bound getPrivacySettings"
      );
      expect(getPrivacySettingsRoute[3]).not.toBe(privacyController.getPrivacySettings);

      expect((updatePrivacySettingsRoute[4] as (...args: never[]) => unknown).name).toBe(
        "bound updatePrivacySettings"
      );
      expect(updatePrivacySettingsRoute[4]).not.toBe(privacyController.updatePrivacySettings);
    });
  });
});
