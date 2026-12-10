import type { Request, Response, NextFunction } from "express";
import {
  requireAuth,
  requireAdmin,
  resolveLogoutUser,
  AuthRequest,
  authMiddleware,
  __authMiddlewareTestables,
} from "../auth.middleware";
import * as JwtUtils from "../jwt.utils";

jest.mock("../jwt.utils");
jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(),
  },
}));
jest.mock("../../viewer/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
  getViewerTokenVersionCacheKey: (viewerId: string) => `auth:viewer:${viewerId}:token_version`,
}));
jest.mock("../../../db/prisma", () => ({
  prisma: {
    viewer: {
      findUnique: jest.fn(),
    },
  },
}));

import { cacheManager } from "../../../utils/cache-manager";
import { getViewerAuthSnapshotById } from "../../viewer/viewer-auth-snapshot.service";
import { prisma } from "../../../db/prisma";

describe("auth.middleware", () => {
  let mockReq: Partial<AuthRequest>;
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
    expect(jsonMock).toHaveBeenCalledWith({ error: "Unauthorized" });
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
    expect(jsonMock).toHaveBeenCalledWith({ error: "Forbidden" });
  });

  it("should allow streamer if viewer role required", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      role: "streamer",
    });

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext, ["viewer"]);

    expect(mockNext).toHaveBeenCalled();
  });

  it("should handle unexpected errors with 401", async () => {
    mockReq.cookies = { auth_token: "good" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockImplementation(() => {
      throw new Error("Unexpected");
    });

    await requireAuth(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(401);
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
  let mockReq: any;
  let mockRes: any;
  let mockNext: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNext = jest.fn();
    mockReq = { cookies: {} };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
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
  let mockReq: any;
  let mockRes: any;
  let mockNext: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNext = jest.fn();
    mockReq = { cookies: { auth_token: "valid" } };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  });

  it("should return 401 Token expired when currentVersion is null", async () => {
    (cacheManager.getOrSetWithTags as jest.Mock).mockResolvedValue(null);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "v1",
      tokenVersion: 1,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Token expired" });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("should return 401 Token expired when currentVersion does not match decoded.tokenVersion", async () => {
    (cacheManager.getOrSetWithTags as jest.Mock).mockResolvedValue(2);

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "v1",
      tokenVersion: 1,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Token expired" });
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

  it("should resolve tokenVersion from snapshot callback and continue on match", async () => {
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({ tokenVersion: 3 });
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (_key: string, resolver: () => Promise<number | null>) => resolver()
    );

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-123",
      tokenVersion: 3,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(getViewerAuthSnapshotById).toHaveBeenCalledWith("viewer-123");
    expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
      "auth:viewer:viewer-123:token_version",
      expect.any(Function),
      60,
      ["viewer:viewer-123", "auth:token-version"]
    );
    expect(mockNext).toHaveBeenCalled();
  });

  it("should skip tokenVersion validation when tokenVersion is undefined", async () => {
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-123",
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(cacheManager.getOrSetWithTags).not.toHaveBeenCalled();
    expect(getViewerAuthSnapshotById).not.toHaveBeenCalled();
    expect(mockNext).toHaveBeenCalled();
  });

  it("should return Token expired when snapshot callback resolves to missing tokenVersion", async () => {
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue(undefined);
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (_key: string, resolver: () => Promise<number | null>) => resolver()
    );

    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-456",
      tokenVersion: 2,
      role: "viewer",
    });

    await requireAuth(mockReq, mockRes, mockNext);

    expect(getViewerAuthSnapshotById).toHaveBeenCalledWith("viewer-456");
    expect(mockRes.status).toHaveBeenCalledWith(401);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Token expired" });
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
    };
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
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Forbidden" });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("fails closed (403) when the allowlist is unset", () => {
    delete process.env.ADMIN_TWITCH_USER_IDS;

    requireAdmin(makeReq("111"), asResponse(mockRes), mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(403);
    expect(mockRes.json).toHaveBeenCalledWith({ error: "Forbidden" });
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

describe("resolveLogoutUser (第 2 輪審查 M1)", () => {
  const findUniqueMock = prisma.viewer.findUnique as jest.Mock;

  let mockReq: Partial<AuthRequest>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  let jsonMock: jest.Mock;
  let statusMock: jest.Mock;

  beforeEach(() => {
    jsonMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    mockReq = { cookies: {} };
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

  it("returns 500 when the version lookup throws", async () => {
    mockReq.cookies = { auth_token: "valid-access" };
    (JwtUtils.verifyAccessToken as jest.Mock).mockReturnValue(accessPayload());
    findUniqueMock.mockRejectedValue(new Error("db down"));

    await resolveLogoutUser(mockReq as AuthRequest, mockRes as Response, mockNext);

    expect(statusMock).toHaveBeenCalledWith(500);
    expect(mockNext).not.toHaveBeenCalled();
  });
});
