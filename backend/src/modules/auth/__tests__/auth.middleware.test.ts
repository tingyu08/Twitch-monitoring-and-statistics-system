import type { PartialWithUndefined } from "../../../utils/omit-undefined";
import type { Request, Response, NextFunction } from "express";

import { fake } from "../../../../test-helpers/private-access";
import {
  requireAuth,
  requireAdmin,
  resolveLogoutUser,
  AuthRequest,
  authMiddleware,
  __authMiddlewareTestables,
} from "../auth.middleware";
import * as JwtUtils from "../../../utils/jwt.utils";

jest.mock("../../../utils/jwt.utils");
jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerTokenVersion: jest.fn(),
}));
jest.mock("../../../db/prisma", () => ({
  prisma: {
    viewer: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { getViewerTokenVersion } from "../../../services/viewer-auth-snapshot.service";
import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";

describe("auth.middleware", () => {
  let mockReq: PartialWithUndefined<AuthRequest>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  let jsonMock: jest.Mock;
  let statusMock: jest.Mock;

  beforeEach(() => {
    jsonMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    mockReq = {
      cookies: {},
    };
    mockRes = {
      status: statusMock,
      json: jsonMock,
    };
    mockNext = jest.fn();
    jest.clearAllMocks();
  });

  it("should return 401 if no cookies", async () => {
    mockReq.cookies = {};
    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);
    expect(statusMock).toHaveBeenCalledWith(401);
    expect(jsonMock).toHaveBeenCalledWith({ error: "Unauthorized", code: "UNAUTHORIZED" });
  });

  it("should return 401 if token invalid", async () => {
    mockReq.cookies = { auth_token: "bad" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(null);
    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);
    expect(statusMock).toHaveBeenCalledWith(401);
  });

  it("should call next if token valid and no roles required", async () => {
    mockReq.cookies = { auth_token: "good" };
    const user = { userId: "u1", role: "viewer" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(user);

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(mockReq.user).toEqual(user);
    expect(mockNext).toHaveBeenCalled();
  });

  it("should return 403 if role not allowed", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      role: "viewer",
    });

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext, ["streamer"]);

    expect(statusMock).toHaveBeenCalledWith(403);
    expect(jsonMock).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
  });

  it("should allow streamer if viewer role required", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      role: "streamer",
    });

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext, ["viewer"]);

    expect(mockNext).toHaveBeenCalled();
  });

  // 非預期例外改 503 + logger.error（舊版吞成 401 無 log）
  it("should log and return 503 on unexpected errors", async () => {
    mockReq.cookies = { auth_token: "good" };
    const err = new Error("Unexpected");
    (JwtUtils.verifyAccessToken as jest.Mock).mockImplementation(() => {
      throw err;
    });

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(503);
    expect(jsonMock).toHaveBeenCalledWith({
      error: "Authentication service unavailable",
      code: "SERVICE_UNAVAILABLE",
    });
    expect(logger.error).toHaveBeenCalledWith(
      "AuthMiddleware",
      "requireAuth failed with unexpected error",
      err
    );
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("returns 503 (not 401) when tokenVersion lookup fails, so clients keep retrying", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "v1",
      tokenVersion: 1,
      role: "viewer",
    });
    const dbErr = new Error("db down");
    (getViewerTokenVersion as jest.Mock).mockRejectedValueOnce(dbErr);

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(503);
    expect(statusMock).not.toHaveBeenCalledWith(401);
    expect(logger.error).toHaveBeenCalledWith(
      "AuthMiddleware",
      "requireAuth failed with unexpected error",
      dbErr
    );
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("still returns 401 without error log when JWT verification fails", async () => {
    mockReq.cookies = { auth_token: "bad" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(null);
    (logger.error as jest.Mock).mockClear();

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("requireAuthHandler uses default allowedRoles parameter", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({ role: "viewer" });

    await __authMiddlewareTestables.requireAuthHandler(
      mockReq as AuthRequest,
      mockRes as Response,
      mockNext
    );

    expect(mockNext).toHaveBeenCalled();
  });
});

describe("auth.middleware - factory pattern & tokenVersion", () => {
  let mockReq: AuthRequest;
  let mockRes: Response & { status: jest.Mock; json: jest.Mock };
  let mockNext: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNext = jest.fn();
    mockReq = fake<AuthRequest>({ cookies: {} });
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as Response & { status: jest.Mock; json: jest.Mock };
  });

  it("requireAuth() factory pattern should return a middleware function", () => {
    const middleware = requireAuth([]);
    expect(typeof middleware).toBe("function");
  });

  it("requireAuth() with no args should return working middleware", async () => {
    mockReq.cookies = { auth_token: "valid" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({ role: "viewer" });

    const middleware = requireAuth();
    await middleware(mockReq, mockRes, mockNext);

    expect(mockNext).toHaveBeenCalled();
  });

  it("factory middleware should work when called", async () => {
    mockReq.cookies = { auth_token: "valid" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({ role: "streamer" });
    const middleware = requireAuth([]);
    await middleware(mockReq, mockRes, mockNext);
    expect(mockNext).toHaveBeenCalled();
  });

  it("factory middleware should enforce roles", async () => {
    mockReq.cookies = { auth_token: "valid" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({ role: "viewer" });
    const middleware = requireAuth(["streamer"]);
    await middleware(mockReq, mockRes, mockNext);
    expect(mockRes.status).toHaveBeenCalledWith(403);
  });

  it("authMiddleware alias should work", () => {
    expect(typeof authMiddleware).toBe("function");
  });
});

describe("auth.middleware - tokenVersion checks", () => {
  let mockReq: AuthRequest;
  let mockRes: Response & { status: jest.Mock; json: jest.Mock };
  let mockNext: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNext = jest.fn();
    mockReq = fake<AuthRequest>({ cookies: { auth_token: "valid" } });
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as Response & { status: jest.Mock; json: jest.Mock };
  });

  it("should return 401 Token expired when currentVersion is null", async () => {
    (getViewerTokenVersion as jest.Mock).mockResolvedValue(null);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "v1",
      tokenVersion: 1,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: "Token expired",
      code: "AUTH_TOKEN_INVALIDATED",
    });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("should return 401 Token expired when currentVersion does not match decoded.tokenVersion", async () => {
    (getViewerTokenVersion as jest.Mock).mockResolvedValue(2);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "v1",
      tokenVersion: 1,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: "Token expired",
      code: "AUTH_TOKEN_INVALIDATED",
    });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("should allow streamer role when allowedRoles includes only viewer (super role)", async () => {
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      role: "streamer",
    });

    await requireAuth(mockReq, mockRes, mockNext, ["viewer"]);

    expect(mockNext).toHaveBeenCalled();
    expect(mockRes.status).not.toHaveBeenCalled();
  });

  it("should resolve tokenVersion directly and continue on match", async () => {
    (getViewerTokenVersion as jest.Mock).mockResolvedValue(3);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-123",
      tokenVersion: 3,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(getViewerTokenVersion).toHaveBeenCalledWith("viewer-123");
    expect(mockNext).toHaveBeenCalled();
  });

  it("should skip tokenVersion validation when tokenVersion is undefined", async () => {
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-123",
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(getViewerTokenVersion).not.toHaveBeenCalled();
    expect(mockNext).toHaveBeenCalled();
  });

  it("should return Token expired when tokenVersion lookup resolves to null", async () => {
    (getViewerTokenVersion as jest.Mock).mockResolvedValue(null);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-456",
      tokenVersion: 2,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(getViewerTokenVersion).toHaveBeenCalledWith("viewer-456");
    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: "Token expired",
      code: "AUTH_TOKEN_INVALIDATED",
    });
    expect(mockNext).not.toHaveBeenCalled();
  });
});

describe("auth.middleware - requireAdmin", () => {
  const ORIGINAL_ADMIN_IDS = process.env.ADMIN_TWITCH_USER_IDS;

  let mockRes: { status: jest.Mock; json: jest.Mock };
  let mockNext: jest.Mock;

  function makeReq(twitchUserId?: string): Request {
    const user = twitchUserId ? { twitchUserId, role: "streamer" } : undefined;
    return { user } as unknown as Request;
  }

  function asResponse(res: { status: jest.Mock; json: jest.Mock }): Response {
    return res as unknown as Response;
  }

  beforeEach(() => {
    mockNext = jest.fn();
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as Response & { status: jest.Mock; json: jest.Mock };
  });

  afterEach(() => {
    if (ORIGINAL_ADMIN_IDS === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = ORIGINAL_ADMIN_IDS;
    }
  });

  it("calls next when twitchUserId is in the allowlist", () => {
    process.env.ADMIN_TWITCH_USER_IDS = "111, 222 ,333";

    requireAdmin(makeReq("222"), asResponse(mockRes), mockNext);

    expect(mockNext).toHaveBeenCalled();
    expect(mockRes.status).not.toHaveBeenCalled();
  });

  it("returns 403 when twitchUserId is not in the allowlist", () => {
    process.env.ADMIN_TWITCH_USER_IDS = "111,222";

    requireAdmin(makeReq("999"), asResponse(mockRes), mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(403);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("fails closed (403) when the allowlist is unset", () => {
    delete process.env.ADMIN_TWITCH_USER_IDS;

    requireAdmin(makeReq("111"), asResponse(mockRes), mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(403);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("fails closed (403) when the allowlist is empty or only separators", () => {
    process.env.ADMIN_TWITCH_USER_IDS = " , ,";

    requireAdmin(makeReq("111"), asResponse(mockRes), mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(403);
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("returns 403 when req.user is missing", () => {
    process.env.ADMIN_TWITCH_USER_IDS = "111";

    requireAdmin(makeReq(), asResponse(mockRes), mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(403);
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("reads the allowlist at request time", () => {
    process.env.ADMIN_TWITCH_USER_IDS = "111";
    requireAdmin(makeReq("222"), asResponse(mockRes), mockNext);
    expect(mockNext).not.toHaveBeenCalled();

    process.env.ADMIN_TWITCH_USER_IDS = "111,222";
    requireAdmin(makeReq("222"), asResponse(mockRes), mockNext);
    expect(mockNext).toHaveBeenCalledTimes(1);
  });
});

describe("resolveLogoutUser", () => {
  const findUniqueMock = prisma.viewer.findUnique as jest.Mock;

  let mockReq: PartialWithUndefined<AuthRequest>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  let jsonMock: jest.Mock;
  let statusMock: jest.Mock;

  beforeEach(() => {
    jsonMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    mockReq = fake<AuthRequest>({ cookies: {} });
    mockRes = { status: statusMock, json: jsonMock };
    mockNext = jest.fn();
    jest.clearAllMocks();
    findUniqueMock.mockResolvedValue({ tokenVersion: 3 });
  });

  function accessPayload(overrides: Record<string, unknown> = {}) {
    return {
      viewerId: "viewer-1",
      twitchUserId: "tw-1",
      displayName: "Viewer One",
      role: "streamer",
      tokenType: "access",
      tokenVersion: 3,
      ...overrides,
    };
  }

  function refreshPayload(overrides: Record<string, unknown> = {}) {
    return { ...accessPayload(), tokenType: "refresh", ...overrides };
  }

  it("accepts a valid access token with matching tokenVersion", async () => {
    mockReq.cookies = { auth_token: "valid-access" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(mockReq.user).toEqual(accessPayload());
    expect(mockNext).toHaveBeenCalled();
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { id: "viewer-1" },
      select: { tokenVersion: true },
    });
  });

  it("falls back to the refresh token when the access tokenVersion mismatches", async () => {
    mockReq.cookies = { auth_token: "stale-access", refresh_token: "valid-refresh" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
    (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(refreshPayload());
    findUniqueMock.mockResolvedValueOnce({ tokenVersion: 2 }).mockResolvedValueOnce({
      tokenVersion: 3,
    });

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(mockReq.user).toEqual(refreshPayload());
    expect(mockNext).toHaveBeenCalled();
  });

  it("treats an access token without tokenVersion as a mismatch and falls back", async () => {
    mockReq.cookies = { auth_token: "no-version-access", refresh_token: "valid-refresh" };
    const { tokenVersion: _removed, ...noVersion } = accessPayload();
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(noVersion);
    (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(refreshPayload());

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(findUniqueMock).toHaveBeenCalledTimes(1);
    expect(mockReq.user).toEqual(refreshPayload());
    expect(mockNext).toHaveBeenCalled();
  });

  it("returns 401 when both tokens are invalid", async () => {
    mockReq.cookies = { auth_token: "bad-access", refresh_token: "bad-refresh" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(null);
    (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(null);

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("returns 401 when the viewer no longer exists", async () => {
    mockReq.cookies = { auth_token: "valid-access" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
    findUniqueMock.mockResolvedValue(null);

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
    expect(mockNext).not.toHaveBeenCalled();
  });

  // DB 版本大於 token 版本＝已撤銷，必須 401。既有不符案例只有
  // DB 較小，=== 誤改 >=（放行已撤銷 token）會假綠，搬移前先鎖住。
  it("returns 401 when the DB tokenVersion is newer than the access token", async () => {
    mockReq.cookies = { auth_token: "revoked-access" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
    findUniqueMock.mockResolvedValue({ tokenVersion: 4 });

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
    expect(mockReq.user).toBeUndefined();
    expect(mockNext).not.toHaveBeenCalled();
  });

  // access 過期（verify 回 null）落 refresh 且版本相符，是此解析器
  // 存在的主因（access 只有 1 小時、extension token 7 天），搬移前鎖住。
  it("falls back to the refresh token when the access token is expired", async () => {
    mockReq.cookies = { auth_token: "expired-access", refresh_token: "valid-refresh" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(null);
    (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(refreshPayload());

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(mockReq.user).toEqual(refreshPayload());
    expect(mockNext).toHaveBeenCalled();
    expect(findUniqueMock).toHaveBeenCalledTimes(1);
  });

  // refresh 嚴格比對三種不通過都 401；無 tokenVersion 不查 DB。
  it.each([
    ["DB tokenVersion is newer", {}, { tokenVersion: 4 }, 1],
    ["refresh token has no tokenVersion", { tokenVersion: undefined }, { tokenVersion: 3 }, 0],
    ["viewer no longer exists", {}, null, 1],
  ])("returns 401 when %s (refresh path)", async (_label, overrides, dbViewer, dbCalls) => {
    mockReq.cookies = { refresh_token: "refresh" };
    (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(refreshPayload(overrides));
    findUniqueMock.mockResolvedValue(dbViewer);

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
    expect(mockReq.user).toBeUndefined();
    expect(mockNext).not.toHaveBeenCalled();
    expect(findUniqueMock).toHaveBeenCalledTimes(dbCalls);
  });

  it("returns 500 when the version lookup throws", async () => {
    mockReq.cookies = { auth_token: "valid-access" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
    const dbErr = new Error("db down");
    findUniqueMock.mockRejectedValue(dbErr);

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(500);
    // catch 必須留 log
    expect(logger.error).toHaveBeenCalledWith("AuthMiddleware", "resolveLogoutUser failed", dbErr);
    expect(mockNext).not.toHaveBeenCalled();
  });

  // checkLogoutTokenVersion LONG 逾時。access 與 refresh 都
  // 有效時卡死，逾時 throw 回 500、不 fallthrough 查 refresh、
  // 不回 401（401 會被前端 proxy 當已撤銷回 200，假登出）。
  it("returns 500 without trying refresh when the version lookup hangs past LONG", async () => {
    jest.useFakeTimers();
    try {
      mockReq.cookies = { auth_token: "access", refresh_token: "refresh" };
      (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(refreshPayload());
      findUniqueMock.mockImplementationOnce(() => new Promise(() => undefined));

      const pending = resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);
      await jest.advanceTimersByTimeAsync(30_000);
      await pending;

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(statusMock).not.toHaveBeenCalledWith(401);
      expect(findUniqueMock).toHaveBeenCalledTimes(1);
      expect(JwtUtils.verifyRefreshToken).not.toHaveBeenCalled();
      expect(mockNext).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        "AuthMiddleware",
        "resolveLogoutUser failed",
        expect.objectContaining({
          name: "TimeoutError",
          message: "checkLogoutTokenVersion timed out",
          timeoutMs: 30_000,
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
