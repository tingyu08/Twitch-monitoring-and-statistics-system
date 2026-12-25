import request from "supertest";

describe("viewer.routes /listen-channels", () => {
  beforeEach(() => {
    jest.resetModules();
  });

  const setupApp = ({ withUser = true }: { withUser?: boolean } = {}) => {
    const requestListen = jest.fn();
    const getChannels = jest.fn((): { channelName: string }[] => []);
    const userFollowFindMany = jest.fn();
    const logError = jest.fn();

    jest.doMock("../../auth/auth.middleware", () => ({
      requireAuth: () => (req: Record<string, unknown>, _res: unknown, next: () => void) => {
        if (withUser) {
          req.user = { viewerId: "viewer-1" };
        }
        next();
      },
    }));

    jest.doMock("../../../middlewares/validate.middleware", () => ({
      validateRequest: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    }));

    jest.doMock("../../../db/prisma", () => ({
      prisma: { userFollow: { findMany: userFollowFindMany } },
    }));

    jest.doMock("../../../services/chat-listener-manager", () => ({
      chatListenerManager: {
        requestListen,
        getChannels,
      },
    }));

    jest.doMock("../viewer.controller", () => ({
      ViewerController: jest.fn(() => ({
        consent: jest.fn(),
        getChannelStats: jest.fn(),
        getChannelDetailAll: jest.fn(),
        getChannels: jest.fn(),
      })),
    }));

    jest.doMock("../viewer-message-stats.controller", () => ({
      ViewerMessageStatsController: jest.fn(() => ({
        getMessageStats: jest.fn(),
      })),
    }));

    jest.doMock("../viewer-privacy.controller", () => ({
      ViewerPrivacyController: jest.fn(() => ({
        getPrivacySettings: jest.fn(),
        updatePrivacySettings: jest.fn(),
        getDataSummary: jest.fn(),
        clearAllMessages: jest.fn(),
        clearChannelMessages: jest.fn(),
        getConsentSettings: jest.fn(),
        updateConsentSettings: jest.fn(),
        acceptAllConsent: jest.fn(),
        requestExport: jest.fn(),
        getExportStatus: jest.fn(),
        downloadExport: jest.fn(),
        requestDeleteAccount: jest.fn(),
        cancelDeletion: jest.fn(),
        getDeletionStatus: jest.fn(),
      })),
    }));

    jest.doMock("../viewer-lifetime-stats.controller", () => ({
      viewerLifetimeStatsController: {
        getLifetimeStats: jest.fn(),
      },
    }));

    jest.doMock("../dashboard-layout.controller", () => ({
      dashboardLayoutController: {
        saveLayout: jest.fn(),
        getLayout: jest.fn(),
        resetLayout: jest.fn(),
      },
    }));

    jest.doMock("../../../utils/logger", () => ({
      logger: {
        error: logError,
        info: jest.fn(),
      },
    }));

    let app: ReturnType<typeof import("express")>;

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const express = require("express");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { viewerApiRoutes } = require("../viewer.routes");

      app = express();
      app.use(express.json());
      app.use("/api/viewer", viewerApiRoutes);
    });

    return {
      app: app!,
      requestListen,
      getChannels,
      userFollowFindMany,
      logError,
    };
  };

  it("returns 400 when channels is missing or invalid", async () => {
    const { app, requestListen } = setupApp();

    const response = await request(app).post("/api/viewer/listen-channels").send({});

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "channels array is required", code: "BAD_REQUEST" });
    expect(requestListen).not.toHaveBeenCalled();
  });

  it("returns 401 when viewerId is missing", async () => {
    const { app, requestListen } = setupApp({ withUser: false });

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({ channels: [{ channelName: "live-a", isLive: true }] });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Not authenticated", code: "UNAUTHORIZED" });
    expect(requestListen).not.toHaveBeenCalled();
  });

  it("ignores client isLive and only requests followed channels that are live in DB", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    userFollowFindMany.mockResolvedValue([
      { channel: { channelName: "live-a", isLive: true } },
      { channel: { channelName: "live-b", isLive: false } },
      // offline-channel is not followed at all
    ]);
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({
        channels: [
          { channelName: "offline-channel", isLive: true },
          { channelName: "live-a", isLive: false },
          { channelName: "live-b", isLive: true },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "正在監聽 1/1 個開台頻道（已略過 2 個未追蹤或未開台的頻道）",
      listening: ["live-a"],
    });

    expect(userFollowFindMany).toHaveBeenCalledWith({
      where: { userId: "viewer-1", userType: "viewer" },
      select: { channel: { select: { channelName: true, isLive: true } } },
    });
    expect(requestListen).toHaveBeenCalledTimes(1);
    expect(requestListen).toHaveBeenCalledWith("live-a", { isLive: true, priority: 10 });
  });

  it("gives priority 10 to the first 24 new joins and priority 1 to the rest", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    const names = Array.from({ length: 25 }, (_, i) => `ch-${String(i + 1).padStart(2, "0")}`);
    userFollowFindMany.mockResolvedValue(
      names.map((channelName) => ({ channel: { channelName, isLive: true } }))
    );
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({ channels: names.map((channelName) => ({ channelName, isLive: true })) });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "正在監聽 25/25 個開台頻道",
      listening: names,
    });

    expect(requestListen).toHaveBeenCalledTimes(25);
    for (let i = 0; i < 24; i++) {
      expect(requestListen).toHaveBeenNthCalledWith(i + 1, names[i], {
        isLive: true,
        priority: 10,
      });
    }
    expect(requestListen).toHaveBeenNthCalledWith(25, names[24], {
      isLive: true,
      priority: 1,
    });
  });

  it("does not overwrite the priority of already-listening channels", async () => {
    const { app, requestListen, getChannels, userFollowFindMany } = setupApp();

    getChannels.mockReturnValue([{ channelName: "live-a" }]);
    userFollowFindMany.mockResolvedValue([
      { channel: { channelName: "live-a", isLive: true } },
      { channel: { channelName: "live-b", isLive: true } },
    ]);
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({
        channels: [
          { channelName: "live-a", isLive: true },
          { channelName: "live-b", isLive: true },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body.listening).toEqual(["live-a", "live-b"]);
    expect(requestListen).toHaveBeenNthCalledWith(1, "live-a", { isLive: true });
    expect(requestListen).toHaveBeenNthCalledWith(2, "live-b", { isLive: true, priority: 10 });
  });

  it("reports channels that could not join due to capacity", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    userFollowFindMany.mockResolvedValue([
      { channel: { channelName: "live-a", isLive: true } },
      { channel: { channelName: "live-b", isLive: true } },
    ]);
    requestListen.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({
        channels: [
          { channelName: "live-a", isLive: true },
          { channelName: "live-b", isLive: true },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "正在監聽 1/2 個開台頻道（1 個因容量不足未能加入）",
      listening: ["live-a"],
    });
  });

  // ZY：以下五案鎖 eligible 查詢搬入 listen-channels.service 前的行為
  it("normalizes both requested and DB channel names, dedupes and keeps request order (ZY)", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    // DB 端名稱未正規化（大小寫/#）且順序與請求相反
    userFollowFindMany.mockResolvedValue([
      { channel: { channelName: "Live-B", isLive: true } },
      { channel: { channelName: "#LIVE-A", isLive: true } },
    ]);
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({
        channels: [
          { channelName: "#Live-A", isLive: true },
          { channelName: "live-a", isLive: true },
          { channelName: "LIVE-B", isLive: true },
          { channelName: "#", isLive: true },
          { channelName: "Ghost", isLive: true },
          { channelName: "#ghost", isLive: true },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "正在監聽 2/2 個開台頻道（已略過 1 個未追蹤或未開台的頻道）",
      listening: ["live-a", "live-b"],
    });
    expect(requestListen.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "live-a",
      "live-b",
    ]);
  });

  it("tolerates follow rows with null channel as not eligible (ZY, defensive only)", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    // channel 為必填關聯，Prisma 不會回 null；此案只鎖防禦寫法不爆
    userFollowFindMany.mockResolvedValue([
      { channel: null },
      { channel: { channelName: "live-a", isLive: true } },
    ]);
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({
        channels: [
          { channelName: "live-a", isLive: true },
          { channelName: "ghost", isLive: true },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body.listening).toEqual(["live-a"]);
  });

  it("returns 500 without touching listener when follow lookup fails (ZY)", async () => {
    const { app, requestListen, getChannels, userFollowFindMany, logError } = setupApp();

    userFollowFindMany.mockRejectedValue(new Error("db down"));

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({ channels: [{ channelName: "live-a", isLive: true }] });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
    expect(logError).toHaveBeenCalledWith(
      "ViewerAPI",
      "Error setting listen channels:",
      expect.any(Error)
    );
    expect(getChannels).not.toHaveBeenCalled();
    expect(requestListen).not.toHaveBeenCalled();
  });

  it("empty channels still queries DB and reports 0/0 (ZY)", async () => {
    const { app, requestListen, userFollowFindMany } = setupApp();

    userFollowFindMany.mockResolvedValue([{ channel: { channelName: "live-a", isLive: true } }]);

    const response = await request(app).post("/api/viewer/listen-channels").send({ channels: [] });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "正在監聽 0/0 個開台頻道",
      listening: [],
    });
    expect(userFollowFindMany).toHaveBeenCalledTimes(1);
    expect(requestListen).not.toHaveBeenCalled();
  });

  it("reads already-listening channels only after the follow lookup resolves (ZY)", async () => {
    const { app, requestListen, getChannels, userFollowFindMany } = setupApp();

    // 查詢進行中 live-a 才變成已在監聽：handler 若提前讀 getChannels，
    // 會誤判為新加入而帶 priority
    userFollowFindMany.mockImplementation(async () => {
      getChannels.mockReturnValue([{ channelName: "live-a" }]);
      return [{ channel: { channelName: "live-a", isLive: true } }];
    });
    requestListen.mockResolvedValue(true);

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({ channels: [{ channelName: "live-a", isLive: true }] });

    expect(response.status).toBe(200);
    expect(requestListen).toHaveBeenCalledWith("live-a", { isLive: true });
  });

  it("returns 500 and logs when listener setup fails", async () => {
    const { app, requestListen, userFollowFindMany, logError } = setupApp();

    userFollowFindMany.mockResolvedValue([{ channel: { channelName: "live-a", isLive: true } }]);
    requestListen.mockRejectedValueOnce(new Error("boom"));

    const response = await request(app)
      .post("/api/viewer/listen-channels")
      .send({ channels: [{ channelName: "live-a", isLive: true }] });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
    expect(logError).toHaveBeenCalledWith(
      "ViewerAPI",
      "Error setting listen channels:",
      expect.any(Error)
    );
  });
});
