type RouterMock = {
  get: jest.Mock;
  post: jest.Mock;
};

describe("auth.routes", () => {
  let routesModule: typeof import("../auth.routes");
  let routerInstances: RouterMock[];

  let oauthRouter: RouterMock;
  let apiRouter: RouterMock;

  let loginHandler: jest.Mock;
  let callbackHandler: jest.Mock;
  let exchangeHandler: jest.Mock;
  let refreshHandler: jest.Mock;

  let authGuardForMe: jest.Mock;
  let authGuardForLogout: jest.Mock;

  let routerFactoryMock: jest.Mock;
  let requireAuthMock: jest.Mock;
  let resolveLogoutUserMock: jest.Mock;
  let socketTokenHandler: jest.Mock;
  let authControllerCtorMock: jest.Mock;

  let clearAuthCookiesMock: jest.Mock;
  let revokeMock: jest.Mock;
  let disconnectViewerSocketsMock: jest.Mock;
  let prismaMock: {
    viewer: { update: jest.Mock; updateMany: jest.Mock; findUnique: jest.Mock };
    streamer: { findUnique: jest.Mock };
    channel: { findFirst: jest.Mock };
    twitchToken: { deleteMany: jest.Mock; findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let getFollowedChannelsMock: jest.Mock;
  let loggerMock: { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let snapshotServiceMock: {
    getViewerAuthSnapshotById: jest.Mock;
    invalidateViewerAuthSnapshot: jest.Mock;
    refreshViewerAuthSnapshot: jest.Mock;
  };

  beforeEach(() => {
    jest.resetModules();
    routerInstances = [];

    loginHandler = jest.fn();
    callbackHandler = jest.fn();
    exchangeHandler = jest.fn();
    refreshHandler = jest.fn();
    socketTokenHandler = jest.fn();
    resolveLogoutUserMock = jest.fn();

    authGuardForMe = jest.fn();
    authGuardForLogout = jest.fn();

    routerFactoryMock = jest.fn(() => {
      const router: RouterMock = {
        get: jest.fn(),
        post: jest.fn(),
      };
      routerInstances.push(router);
      return router;
    });

    requireAuthMock = jest
      .fn()
      .mockReturnValueOnce(authGuardForMe)
      .mockReturnValueOnce(authGuardForLogout);

    authControllerCtorMock = jest.fn().mockImplementation(() => ({
      login: loginHandler,
      twitchCallback: callbackHandler,
      exchange: exchangeHandler,
      refresh: refreshHandler,
      getSocketToken: socketTokenHandler,
    }));

    clearAuthCookiesMock = jest.fn();
    prismaMock = {
      viewer: {
        update: jest.fn().mockResolvedValue({ twitchUserId: "tw-updated" }),
        // TY/TI：正式路徑是版本條件 updateMany + findUnique
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ twitchUserId: "tw-updated" }),
      },
      streamer: { findUnique: jest.fn().mockResolvedValue(null) },
      channel: { findFirst: jest.fn().mockResolvedValue(null) },
      twitchToken: {
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      // WF：登出 tx 刪 refresh family 走 $executeRaw
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(prismaMock)
      ),
    };
    revokeMock = jest.fn().mockResolvedValue(undefined);
    disconnectViewerSocketsMock = jest.fn();
    getFollowedChannelsMock = jest.fn();
    loggerMock = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    snapshotServiceMock = {
      getViewerAuthSnapshotById: jest.fn(),
      invalidateViewerAuthSnapshot: jest.fn(),
      refreshViewerAuthSnapshot: jest.fn().mockResolvedValue(undefined),
    };

    jest.doMock("express", () => ({
      Router: routerFactoryMock,
    }));

    jest.doMock("../auth.controller", () => ({
      AuthController: authControllerCtorMock,
      clearAuthCookies: clearAuthCookiesMock,
    }));

    jest.doMock("../auth.middleware", () => ({
      requireAuth: requireAuthMock,
      resolveLogoutUser: resolveLogoutUserMock,
    }));

    jest.doMock("../../../services/twitch-token-revocation", () => ({
      revokeTwitchTokensBestEffort: revokeMock,
    }));

    // ZS：gateway 必須 mock，否則真實例 io 為 null 直接返回，漏斷 socket 也假綠
    jest.doMock("../../../services/websocket.gateway", () => ({
      webSocketGateway: { disconnectViewerSockets: disconnectViewerSocketsMock },
    }));

    jest.doMock("../../../db/prisma", () => ({
      prisma: prismaMock,
    }));

    jest.doMock("../../viewer/viewer.service", () => ({
      getFollowedChannels: getFollowedChannelsMock,
    }));

    jest.doMock("../../../utils/logger", () => ({
      logger: loggerMock,
    }));

    jest.doMock("../../../services/viewer-auth-snapshot.service", () => ({
      getViewerAuthSnapshotById: snapshotServiceMock.getViewerAuthSnapshotById,
      invalidateViewerAuthSnapshot: snapshotServiceMock.invalidateViewerAuthSnapshot,
      refreshViewerAuthSnapshot: snapshotServiceMock.refreshViewerAuthSnapshot,
    }));

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      routesModule = require("../auth.routes") as typeof import("../auth.routes");
    });

    [oauthRouter, apiRouter] = routerInstances;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("registers all OAuth routes with controller handlers", () => {
    expect(routerFactoryMock).toHaveBeenCalledTimes(2);
    expect(authControllerCtorMock).toHaveBeenCalledTimes(1);

    expect(oauthRouter.get).toHaveBeenCalledWith("/login", loginHandler);
    expect(oauthRouter.get).toHaveBeenCalledWith("/callback", callbackHandler);
    expect(oauthRouter.post).toHaveBeenCalledWith(
      "/exchange",
      expect.any(Function),
      expect.any(Function),
      exchangeHandler
    );
  });

  it("registers authenticated API routes with middleware and handlers", () => {
    // requireAuth 只用在 /me 與 /socket-token；第 2 輪審查 M1：登出改掛 resolveLogoutUser。
    expect(requireAuthMock).toHaveBeenCalledTimes(2);
    expect(requireAuthMock).toHaveBeenNthCalledWith(1);
    expect(requireAuthMock).toHaveBeenNthCalledWith(2);

    // PS：/me 掛 noCache（身分資料不進瀏覽器快取）
    expect(apiRouter.get).toHaveBeenCalledWith(
      "/me",
      authGuardForMe,
      expect.any(Function),
      routesModule.getMeHandler
    );
    expect(apiRouter.post).toHaveBeenCalledWith(
      "/logout",
      expect.any(Function), // SW logoutLimiter
      resolveLogoutUserMock,
      routesModule.logoutHandler
    );
    expect(apiRouter.post).toHaveBeenCalledWith(
      "/socket-token",
      authGuardForLogout,
      socketTokenHandler
    );
  });

  it("registers refresh endpoint with its dedicated limiter and no auth middleware", () => {
    expect(apiRouter.post).toHaveBeenCalledWith("/refresh", expect.any(Function), refreshHandler);
  });

  it("exports the router instances used during route registration", () => {
    expect(routesModule.oauthRoutes).toBe(oauthRouter);
    expect(routesModule.apiRoutes).toBe(apiRouter);
  });

  it("getMeHandler returns viewer profile and preheats channels cache", async () => {
    const req = {
      user: {
        role: "viewer",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
        displayName: "Viewer One",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    snapshotServiceMock.getViewerAuthSnapshotById.mockResolvedValue({
      consentedAt: new Date("2026-03-01T00:00:00.000Z"),
      consentVersion: 3,
    });
    getFollowedChannelsMock.mockResolvedValue([]);

    await routesModule.getMeHandler(req, res);
    await Promise.resolve();

    expect(snapshotServiceMock.getViewerAuthSnapshotById).toHaveBeenCalledWith("viewer-1");
    expect(getFollowedChannelsMock).toHaveBeenCalledWith("viewer-1");
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        viewerId: "viewer-1",
        role: "viewer",
        consentedAt: "2026-03-01T00:00:00.000Z",
        consentVersion: 3,
      })
    );
    // 第 6 輪審查 DP：info log 不帶 viewerId
    expect(loggerMock.info).toHaveBeenCalledWith("AuthAPI", "Preheated channels cache");
    expect(JSON.stringify(loggerMock.info.mock.calls)).not.toContain("viewer-1");
  });

  it("getMeHandler works for streamer role with viewerId and string consentedAt from Redis cache (review-r4-X)", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    // Redis JSON 化後 consentedAt 是字串，不是 Date
    snapshotServiceMock.getViewerAuthSnapshotById.mockResolvedValue({
      consentedAt: "2026-03-01T00:00:00.000Z",
      consentVersion: 3,
    });
    getFollowedChannelsMock.mockResolvedValue([]);

    await routesModule.getMeHandler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        consentedAt: "2026-03-01T00:00:00.000Z",
        consentVersion: 3,
      })
    );
  });

  it("getMeHandler 以 DB 為準回 displayName/avatarUrl/channelUrl，不回 JWT 舊值（US）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
        displayName: "OldName",
        avatarUrl: "https://old/avatar.png",
        channelUrl: "https://www.twitch.tv/old_login",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    snapshotServiceMock.getViewerAuthSnapshotById.mockResolvedValue({
      consentedAt: null,
      consentVersion: null,
    });
    getFollowedChannelsMock.mockResolvedValue([]);
    prismaMock.streamer.findUnique.mockResolvedValue({
      displayName: "NewName",
      avatarUrl: "https://new/avatar.png",
    });
    prismaMock.channel.findFirst.mockResolvedValue({ channelName: "new_login" });

    await routesModule.getMeHandler(req, res);

    expect(prismaMock.streamer.findUnique).toHaveBeenCalledWith({
      where: { id: "streamer-1" },
      select: { displayName: true, avatarUrl: true },
    });
    expect(prismaMock.channel.findFirst).toHaveBeenCalledWith({
      where: { streamerId: "streamer-1", twitchChannelId: "tw-1" },
      select: { channelName: true },
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "NewName",
        avatarUrl: "https://new/avatar.png",
        channelUrl: "https://www.twitch.tv/new_login",
      })
    );
  });

  it("getMeHandler 查無 streamer 列時退回 JWT 顯示值（US）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-gone",
        twitchUserId: "tw-9",
        displayName: "JwtName",
        avatarUrl: "https://jwt/avatar.png",
        channelUrl: "https://www.twitch.tv/jwt_login",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;

    await routesModule.getMeHandler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "JwtName",
        avatarUrl: "https://jwt/avatar.png",
        channelUrl: "https://www.twitch.tv/jwt_login",
      })
    );
  });

  // ZY：以下六案鎖 resolveStreamerProfile 搬入 me-profile.service 前的行為
  it("getMeHandler DB avatarUrl 為 null 時回空字串、不退回 JWT 頭像（ZY）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        twitchUserId: "tw-1",
        displayName: "JwtName",
        avatarUrl: "https://jwt/avatar.png",
        channelUrl: "https://www.twitch.tv/jwt_login",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.streamer.findUnique.mockResolvedValue({ displayName: "DbName", avatarUrl: null });
    prismaMock.channel.findFirst.mockResolvedValue(null);

    await routesModule.getMeHandler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "DbName",
        avatarUrl: "",
        channelUrl: "https://www.twitch.tv/jwt_login",
      })
    );
  });

  it("getMeHandler 無 twitchUserId 時不查 channel、channelUrl 退回 JWT（ZY）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        displayName: "JwtName",
        channelUrl: "https://www.twitch.tv/jwt_login",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.streamer.findUnique.mockResolvedValue({ displayName: "DbName", avatarUrl: null });
    // mock 回非 null：守衛若被拿掉，undefined 條件消失會查到任意頻道，
    // channelUrl 會變成 other_login 而非 JWT 值
    prismaMock.channel.findFirst.mockResolvedValue({ channelName: "other_login" });

    await routesModule.getMeHandler(req, res);

    expect(prismaMock.channel.findFirst).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ channelUrl: "https://www.twitch.tv/jwt_login" })
    );
  });

  it("getMeHandler 查無 streamer 列但 channel 有值時顯示名退 JWT、channelUrl 用 DB（ZY）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-gone",
        twitchUserId: "tw-9",
        displayName: "JwtName",
        avatarUrl: "https://jwt/avatar.png",
        channelUrl: "https://www.twitch.tv/jwt_login",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.streamer.findUnique.mockResolvedValue(null);
    prismaMock.channel.findFirst.mockResolvedValue({ channelName: "db_login" });

    await routesModule.getMeHandler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "JwtName",
        avatarUrl: "https://jwt/avatar.png",
        channelUrl: "https://www.twitch.tv/db_login",
      })
    );
  });

  it("getMeHandler streamer 查詢失敗回 500 且不查 snapshot/不預熱（ZY/XA）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.streamer.findUnique.mockRejectedValue(new Error("db down"));

    await routesModule.getMeHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(loggerMock.error).toHaveBeenCalledWith("AuthAPI", "GET /me failed", expect.any(Error));
    expect(snapshotServiceMock.getViewerAuthSnapshotById).not.toHaveBeenCalled();
    expect(getFollowedChannelsMock).not.toHaveBeenCalled();
  });

  it("getMeHandler channel 查詢失敗回 500 且不查 snapshot/不預熱（ZY/XA）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.streamer.findUnique.mockResolvedValue({ displayName: "DbName", avatarUrl: null });
    prismaMock.channel.findFirst.mockRejectedValue(new Error("db down"));

    await routesModule.getMeHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(loggerMock.error).toHaveBeenCalledWith("AuthAPI", "GET /me failed", expect.any(Error));
    expect(snapshotServiceMock.getViewerAuthSnapshotById).not.toHaveBeenCalled();
    expect(getFollowedChannelsMock).not.toHaveBeenCalled();
  });

  // AAF：profile 兩查詢各包 SHORT，任一卡死 5 秒回 500（不退回 JWT、
  // 不查 snapshot/不預熱）；兩方向各一支，漏包任一支都會紅。
  it.each([
    ["streamer", "resolveMeProfile streamer lookup timed out"],
    ["channel", "resolveMeProfile channel lookup timed out"],
  ])("getMeHandler %s 查詢卡死 SHORT 逾時回 500（AAF）", async (which, message) => {
    jest.useFakeTimers();
    try {
      const req = {
        user: {
          role: "streamer",
          streamerId: "streamer-1",
          viewerId: "viewer-1",
          twitchUserId: "tw-1",
          displayName: "JwtName",
        },
      } as any;
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
      if (which === "streamer") {
        prismaMock.streamer.findUnique.mockImplementationOnce(() => new Promise(() => undefined));
        prismaMock.channel.findFirst.mockResolvedValue({ channelName: "db_login" });
      } else {
        prismaMock.streamer.findUnique.mockResolvedValue({
          displayName: "DbName",
          avatarUrl: null,
        });
        prismaMock.channel.findFirst.mockImplementationOnce(() => new Promise(() => undefined));
      }

      const pending = routesModule.getMeHandler(req, res);
      await jest.advanceTimersByTimeAsync(5_000);
      await pending;

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledTimes(1);
      expect(loggerMock.error).toHaveBeenCalledWith(
        "AuthAPI",
        "GET /me failed",
        expect.objectContaining({ name: "TimeoutError", message, timeoutMs: 5_000 })
      );
      expect(snapshotServiceMock.getViewerAuthSnapshotById).not.toHaveBeenCalled();
      expect(getFollowedChannelsMock).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("getMeHandler streamer 與 channel 查詢並行、snapshot 等 profile 完成（ZY）", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-1",
        twitchUserId: "tw-1",
      },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    let resolveStreamer: (value: unknown) => void = () => undefined;
    prismaMock.streamer.findUnique.mockReturnValue(
      new Promise((resolve) => {
        resolveStreamer = resolve;
      })
    );
    prismaMock.channel.findFirst.mockResolvedValue({ channelName: "db_login" });
    snapshotServiceMock.getViewerAuthSnapshotById.mockResolvedValue({
      consentedAt: null,
      consentVersion: null,
    });
    getFollowedChannelsMock.mockResolvedValue([]);

    const pending = routesModule.getMeHandler(req, res);
    await Promise.resolve();
    // streamer 查詢懸住時 channel 已被呼叫（並行），snapshot 尚未（XA 依序）
    expect(prismaMock.channel.findFirst).toHaveBeenCalledTimes(1);
    expect(snapshotServiceMock.getViewerAuthSnapshotById).not.toHaveBeenCalled();

    resolveStreamer({ displayName: "DbName", avatarUrl: null });
    await pending;

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ channelUrl: "https://www.twitch.tv/db_login" })
    );
  });

  it("getMeHandler logs warning when preheat fails", async () => {
    const req = {
      user: {
        role: "viewer",
        viewerId: "viewer-2",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;
    const preheatError = new Error("preheat failed");

    snapshotServiceMock.getViewerAuthSnapshotById.mockResolvedValue(null);
    getFollowedChannelsMock.mockRejectedValue(preheatError);

    await routesModule.getMeHandler(req, res);
    await Promise.resolve();

    expect(loggerMock.warn).toHaveBeenCalledWith(
      "AuthAPI",
      "Failed to preheat channels cache:",
      preheatError
    );
  });

  it("getMeHandler returns 500 when profile lookup throws", async () => {
    const req = {
      user: {
        role: "viewer",
        viewerId: "viewer-3",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    snapshotServiceMock.getViewerAuthSnapshotById.mockRejectedValue(new Error("db error"));

    await routesModule.getMeHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Failed to load user profile",
      code: "INTERNAL_ERROR",
    });
    // 第 6 輪審查 BX：catch 必須留 log
    expect(loggerMock.error).toHaveBeenCalledWith("AuthAPI", "GET /me failed", expect.any(Error));
  });

  it("getMeHandler skips viewer snapshot lookup when viewerId is missing", async () => {
    const req = {
      user: {
        role: "viewer",
        twitchUserId: "tw-missing",
        consentedAt: "2026-03-02T00:00:00.000Z",
        consentVersion: 9,
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    await routesModule.getMeHandler(req, res);

    expect(snapshotServiceMock.getViewerAuthSnapshotById).not.toHaveBeenCalled();
    expect(getFollowedChannelsMock).not.toHaveBeenCalled();
    // ZY：無 streamerId 時 profile 兩查詢都不呼叫
    expect(prismaMock.streamer.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.channel.findFirst).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "viewer",
        twitchUserId: "tw-missing",
        consentedAt: "2026-03-02T00:00:00.000Z",
        consentVersion: 9,
      })
    );
  });

  it("logoutHandler clears cookies and revokes viewer tokens", async () => {
    const req = {
      user: {
        role: "viewer",
        viewerId: "viewer-4",
        twitchUserId: "tw-4",
        tokenVersion: 3,
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    await routesModule.logoutHandler(req, res);

    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(prismaMock.viewer.updateMany).toHaveBeenCalledWith({
      where: { id: "viewer-4", tokenVersion: 3 },
      data: { tokenVersion: { increment: 1 } },
    });
    // 第 6 輪 AW：DB 遞增後同步刪除三個 auth key，讓登出前 fill 失效
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).toHaveBeenCalledWith("viewer-4", [
      "tw-updated",
    ]);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({ values: ["viewer-4"] })
    );
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  it("logoutHandler revokes streamer tokens for streamer users", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    await routesModule.logoutHandler(req, res);

    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({ values: ["streamer-1"] })
    );
    expect(prismaMock.viewer.update).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  it("logoutHandler bumps viewer tokenVersion for streamer-role users that carry a viewerId", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-2",
        viewerId: "viewer-5",
        twitchUserId: "tw-5",
        tokenVersion: 3,
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    await routesModule.logoutHandler(req, res);

    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(prismaMock.viewer.updateMany).toHaveBeenCalledWith({
      where: { id: "viewer-5", tokenVersion: 3 },
      data: { tokenVersion: { increment: 1 } },
    });
    // 第 6 輪 AW：DB 遞增後同步刪除三個 auth key，讓登出前 fill 失效
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).toHaveBeenCalledWith("viewer-5", [
      "tw-updated",
    ]);
    // 第 6 輪 AY：token 刪除不依 role，viewerId OR streamerId 一次刪
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({ values: ["viewer-5", "streamer-2"] })
    );
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  it("logoutHandler skips streamer token revoke when streamerId is missing", async () => {
    const req = {
      user: {
        role: "streamer",
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    await routesModule.logoutHandler(req, res);

    expect(prismaMock.viewer.update).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  it("logoutHandler revokes Twitch tokens after responding (viewer branch, M1)", async () => {
    const req = {
      user: {
        role: "viewer",
        viewerId: "viewer-4",
        twitchUserId: "tw-4",
        tokenVersion: 3,
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    prismaMock.$queryRaw.mockResolvedValueOnce([
      { accessToken: "enc-1", refreshToken: "enc-r1" },
      { accessToken: "enc-2", refreshToken: null },
    ]);

    await routesModule.logoutHandler(req, res);

    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({ values: ["viewer-4"] })
    );
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
    expect(revokeMock).toHaveBeenCalledWith(["enc-1", "enc-r1", "enc-2"]); // 第 6 輪審查 GI/GE
  });

  it("logoutHandler still returns 200 when the Twitch revoke fails (M1)", async () => {
    const req = {
      user: {
        role: "streamer",
        streamerId: "streamer-1",
        viewerId: "viewer-6",
        twitchUserId: "tw-6",
        tokenVersion: 3,
      },
    } as any;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as any;

    prismaMock.$queryRaw.mockResolvedValueOnce([{ accessToken: "enc-9" }]);
    revokeMock.mockRejectedValueOnce(new Error("twitch down"));

    await expect(routesModule.logoutHandler(req, res)).resolves.toBeUndefined();

    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
    expect(revokeMock).toHaveBeenCalledWith(["enc-9"]);
  });
  it("logoutHandler returns 500 and does not clear cookies when transaction fails", async () => {
    const req = { user: { role: "viewer", viewerId: "viewer-7" } } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.$transaction.mockRejectedValueOnce(new Error("db down"));

    await routesModule.logoutHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Logout failed", code: "INTERNAL_ERROR" });
    expect(clearAuthCookiesMock).not.toHaveBeenCalled();
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).not.toHaveBeenCalled();
  });

  // TY/TI：版本已不符（已撤銷/已重新登入）時不刪新 token，仍回 200
  it("logoutHandler does not delete tokens when tokenVersion already changed", async () => {
    const req = {
      user: { role: "viewer", viewerId: "viewer-8", twitchUserId: "tw-8", tokenVersion: 3 },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.viewer.updateMany.mockResolvedValueOnce({ count: 0 });

    await routesModule.logoutHandler(req, res);

    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  // ZS：登出交易移 service 前先鎖順序——snapshot/disconnect 在回應前、revoke 在回應後
  it("logoutHandler orders snapshot/disconnect before response and revoke after it (ZS)", async () => {
    const req = {
      user: { role: "streamer", streamerId: "streamer-1", viewerId: "viewer-4", tokenVersion: 3 },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.$queryRaw.mockResolvedValueOnce([{ accessToken: "enc-1", refreshToken: null }]);

    await routesModule.logoutHandler(req, res);

    expect(disconnectViewerSocketsMock).toHaveBeenCalledWith("viewer-4");
    const order = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
    expect(order(snapshotServiceMock.refreshViewerAuthSnapshot)).toBeLessThan(
      order(disconnectViewerSocketsMock)
    );
    expect(order(disconnectViewerSocketsMock)).toBeLessThan(order(clearAuthCookiesMock));
    expect(order(clearAuthCookiesMock)).toBeLessThan(order(res.json));
    expect(order(res.json)).toBeLessThan(order(revokeMock));
    expect(revokeMock).toHaveBeenCalledWith(["enc-1"]);
  });

  it("logoutHandler still returns 200 and warns when disconnecting sockets throws (ZS)", async () => {
    const req = {
      user: { role: "viewer", viewerId: "viewer-4", tokenVersion: 3 },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    const disconnectError = new Error("gateway down");
    disconnectViewerSocketsMock.mockImplementationOnce(() => {
      throw disconnectError;
    });

    await routesModule.logoutHandler(req, res);

    expect(loggerMock.warn).toHaveBeenCalledWith(
      "AuthAPI",
      "Failed to disconnect viewer sockets on logout:",
      disconnectError
    );
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  // ZS：count=0（已撤銷/已重新登入）仍清 cookie、仍呼叫 revoke([])，但不斷 socket
  it("logoutHandler clears cookies and revokes empty list when tokenVersion already changed (ZS)", async () => {
    const req = {
      user: { role: "viewer", viewerId: "viewer-8", twitchUserId: "tw-8", tokenVersion: 3 },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.viewer.updateMany.mockResolvedValueOnce({ count: 0 });

    await routesModule.logoutHandler(req, res);

    expect(disconnectViewerSocketsMock).not.toHaveBeenCalled();
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(revokeMock).toHaveBeenCalledWith([]);
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });

  // ZS：tx callback 跑完才 reject（commit 失敗）——已收集的 token 不可撤銷、不清 cookie
  it("logoutHandler returns 500 without side effects when commit fails after callback (ZS)", async () => {
    const req = {
      user: { role: "viewer", viewerId: "viewer-7", tokenVersion: 3 },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;
    prismaMock.$queryRaw.mockResolvedValueOnce([{ accessToken: "enc-7", refreshToken: null }]);
    const commitError = new Error("commit failed");
    prismaMock.$transaction.mockImplementationOnce(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        await callback(prismaMock);
        throw commitError;
      }
    );

    await routesModule.logoutHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Logout failed", code: "INTERNAL_ERROR" });
    expect(loggerMock.error).toHaveBeenCalledWith(
      "AuthAPI",
      "Logout transaction failed",
      commitError
    );
    expect(clearAuthCookiesMock).not.toHaveBeenCalled();
    expect(snapshotServiceMock.refreshViewerAuthSnapshot).not.toHaveBeenCalled();
    expect(disconnectViewerSocketsMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
  });

  // ZS/TY：有 viewerId 但缺 tokenVersion——tx 仍開、零刪除（含 streamer token）、仍回 200
  it("logoutHandler deletes nothing when viewerId present but tokenVersion missing (ZS)", async () => {
    const req = {
      user: { role: "streamer", streamerId: "streamer-1", viewerId: "viewer-9" },
    } as any;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as any;

    await routesModule.logoutHandler(req, res);

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.viewer.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(revokeMock).toHaveBeenCalledWith([]);
    expect(res.json).toHaveBeenCalledWith({ message: "Logged out successfully" });
  });
});
