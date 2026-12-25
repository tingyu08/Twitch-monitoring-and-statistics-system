import { AuthController, clearAuthCookies, AUTH_COOKIE_OPTIONS } from "../auth.controller";
import { Request, Response } from "express";
import { TwitchOAuthClient } from "../../../utils/twitch-oauth.client";
import * as AuthService from "../auth.service";
import * as JwtUtils from "../../../utils/jwt.utils";
import * as ViewerAuthSnapshotService from "../../../services/viewer-auth-snapshot.service";
import crypto from "crypto";
import axios from "axios";
import { env } from "../../../config/env";
import { authLogger } from "../../../utils/logger";

// Must mock prisma before auth modules are loaded (auth.controller -> auth.service -> prisma)
jest.mock("../../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    streamer: { upsert: jest.fn(), findUnique: jest.fn() },
    channel: { upsert: jest.fn(), findFirst: jest.fn() },
    viewer: { upsert: jest.fn(), findUnique: jest.fn() },
    twitchToken: {
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  authLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("../../../jobs/sync-user-follows.job", () => ({
  triggerFollowSyncForUser: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn().mockImplementation((fn: () => unknown) => fn()),
}));

jest.mock("../../../utils/crypto.utils", () => ({
  encryptToken: jest.fn().mockReturnValue("encrypted_token"),
}));

jest.mock("../auth.service");
jest.mock("../../../utils/jwt.utils");
// Only randomBytes is stubbed; the rest stays real because the "actual jwt utils" refresh test
// loads the real jsonwebtoken, which needs crypto.createSecretKey/createHmac.
jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomBytes: jest.fn(),
}));
jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
  invalidateViewerAuthSnapshot: jest.fn(),
}));

// Mock axios for isAxiosError usage
jest.mock("axios", () => ({
  ...jest.requireActual("axios"),
  isAxiosError: jest.fn(),
}));

describe("AuthController", () => {
  let controller: AuthController;
  let mockTwitchClient: jest.Mocked<TwitchOAuthClient>;
  let mockReq: Partial<Request> & { user?: unknown };
  let mockRes: Partial<Response>;
  let jsonMock: jest.Mock;
  let statusMock: jest.Mock;
  let redirectMock: jest.Mock;
  let cookieMock: jest.Mock;
  let clearCookieMock: jest.Mock;

  beforeEach(() => {
    mockTwitchClient = {
      getOAuthUrl: jest.fn(),
      getAccessToken: jest.fn(),
      getUserInfo: jest.fn(),
      getBroadcasterSubscriptions: jest.fn(),
    } as unknown as jest.Mocked<TwitchOAuthClient>;

    controller = new AuthController(mockTwitchClient);

    jsonMock = jest.fn();
    redirectMock = jest.fn();
    cookieMock = jest.fn();
    clearCookieMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });

    mockReq = {
      cookies: {},
      query: {},
      body: {},
      user: undefined,
    } as unknown as Partial<Request>;

    mockRes = {
      json: jsonMock,
      status: statusMock,
      redirect: redirectMock,
      cookie: cookieMock,
      clearCookie: clearCookieMock,
      setHeader: jest.fn(),
    } as unknown as Partial<Response>;

    jest.clearAllMocks();

    (ViewerAuthSnapshotService.getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({
      id: "viewer-1",
      twitchUserId: "twitch-1",
      tokenVersion: 1,
      consentedAt: null,
      consentVersion: 1,
      isAnonymized: false,
    });

    (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(false);
  });

  // ============================================================
  // login
  // ============================================================
  describe("login", () => {
    it("should redirect to twitch auth url and set state cookie", async () => {
      (crypto.randomBytes as jest.Mock).mockReturnValue({
        toString: () => "random_state",
      });
      mockTwitchClient.getOAuthUrl.mockReturnValue("http://twitch.auth.url");

      await controller.login(mockReq as Request, mockRes as Response);

      expect(cookieMock).toHaveBeenCalledWith(
        "twitch_auth_state",
        "random_state",
        expect.any(Object)
      );
      expect(redirectMock).toHaveBeenCalledWith("http://twitch.auth.url");
    });

    it("should pass state to getOAuthUrl", async () => {
      (crypto.randomBytes as jest.Mock).mockReturnValue({
        toString: () => "my_state",
      });
      mockTwitchClient.getOAuthUrl.mockReturnValue("http://twitch.auth.url/with_state");

      await controller.login(mockReq as Request, mockRes as Response);

      expect(mockTwitchClient.getOAuthUrl).toHaveBeenCalledWith("my_state", expect.any(Object));
    });

    it("should handle errors and return 500", async () => {
      (crypto.randomBytes as jest.Mock).mockImplementation(() => {
        throw new Error("Crypto Error");
      });

      await controller.login(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Internal Server Error",
        code: "INTERNAL_ERROR",
      });
    });

    it("should create AuthController with default TwitchOAuthClient when no client passed", () => {
      const defaultController = new AuthController();
      expect(defaultController).toBeDefined();
    });
  });

  // ============================================================
  // twitchCallback
  // ============================================================
  describe("twitchCallback", () => {
    it("should handle state mismatch (CSRF)", async () => {
      mockReq.query = { state: "state1", code: "code1" };
      mockReq.cookies = { twitch_auth_state: "state2" };

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(403);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Invalid state parameter (CSRF detected)",
        code: "AUTH_STATE_INVALID",
      });
    });

    it("should reject when state is missing in query", async () => {
      mockReq.query = { code: "code1" };
      mockReq.cookies = { twitch_auth_state: "state1" };

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(403);
    });

    it("should reject when stored state cookie is missing", async () => {
      mockReq.query = { state: "state1", code: "code1" };
      mockReq.cookies = {};

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(403);
    });

    it("should handle missing code after valid state", async () => {
      mockReq.query = { state: "state1" };
      mockReq.cookies = { twitch_auth_state: "state1" };

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Authorization code missing",
        code: "AUTH_CODE_MISSING",
      });
    });

    it("should succeed login and set auth cookies, then redirect to dashboard", async () => {
      mockReq.query = { state: "state1", code: "valid_code" };
      mockReq.cookies = { twitch_auth_state: "state1" };

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(AuthService.handleStreamerTwitchCallback).toHaveBeenCalledWith("valid_code");
      expect(cookieMock).toHaveBeenCalledWith("auth_token", "at", expect.any(Object));
      expect(cookieMock).toHaveBeenCalledWith("refresh_token", "rt", expect.any(Object));
      expect(redirectMock).toHaveBeenCalledWith(expect.stringContaining("/dashboard/viewer"));
    });

    // 第 6 輪審查 DI：redirect 以正規化 origin 為前綴，不產生雙斜線。
    it("should redirect using env.frontendOrigin without double slash", async () => {
      mockReq.query = { state: "state1", code: "valid_code" };
      mockReq.cookies = { twitch_auth_state: "state1" };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });
      const original = env.frontendOrigin;
      env.frontendOrigin = "https://dashboard.example.com";
      try {
        await controller.twitchCallback(mockReq as Request, mockRes as Response);
        expect(redirectMock).toHaveBeenCalledWith("https://dashboard.example.com/dashboard/viewer");
      } finally {
        env.frontendOrigin = original;
      }
    });

    it("should redirect to error page on service failure", async () => {
      mockReq.query = { state: "state1", code: "code1" };
      mockReq.cookies = { twitch_auth_state: "state1" };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(
        new Error("Service failure")
      );

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(redirectMock).toHaveBeenCalledWith(
        expect.stringContaining("/auth/error?reason=internal_error")
      );
    });

    it("should redirect to error when Twitch returns error query param", async () => {
      mockReq.query = {
        error: "access_denied",
        error_description: "User denied access",
      };
      await controller.twitchCallback(mockReq as Request, mockRes as Response);
      expect(redirectMock).toHaveBeenCalledWith(
        expect.stringContaining("/auth/error?reason=access_denied")
      );
    });

    // 第 6 輪審查 DW O1：未驗證 query 不得偽造 log 行或夾帶 redirect 參數
    it("whitelists error code, strips control chars from description and encodes redirect", async () => {
      (authLogger.warn as jest.Mock).mockClear();
      mockReq.query = {
        error: "x&next=https://evil.example\nFAKE",
        error_description: `denied\r\n[INFO] forged line${"a".repeat(500)}`,
      };
      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(redirectMock).toHaveBeenCalledWith(
        `${env.frontendOrigin}/auth/error?reason=unknown_error`
      );
      const logged = (authLogger.warn as jest.Mock).mock.calls[0][0] as string;
      expect(logged).not.toMatch(/[\r\n]/);
      expect(logged).not.toContain("evil.example");
      expect(
        logged.startsWith("Twitch Auth Error: unknown_error - denied [INFO] forged line")
      ).toBe(true);
      expect(logged.length).toBeLessThan(260);
    });

    it("should redirect to error page on non-Error exception", async () => {
      mockReq.query = { state: "state1", code: "code1" };
      mockReq.cookies = { twitch_auth_state: "state1" };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue("string error");

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(redirectMock).toHaveBeenCalledWith(
        expect.stringContaining("/auth/error?reason=internal_error")
      );
    });

    it("should clear state cookie on successful state validation", async () => {
      mockReq.query = { state: "state1", code: "code1" };
      mockReq.cookies = { twitch_auth_state: "state1" };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.twitchCallback(mockReq as Request, mockRes as Response);

      expect(clearCookieMock).toHaveBeenCalledWith("twitch_auth_state");
    });
  });

  // ============================================================
  // exchange (BFF endpoint)
  // ============================================================
  describe("exchange", () => {
    it("should return accessToken and refreshToken on success", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(jsonMock).toHaveBeenCalledWith({ accessToken: "at", refreshToken: "rt" });
    });

    it("should return 400 when code is missing", async () => {
      mockReq.body = {};
      mockReq.cookies = {};

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Authorization code missing",
        code: "AUTH_CODE_MISSING",
      });
    });

    it("should return 403 when state cookie exists but state param is missing", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = { twitch_auth_state: "stored_state" };

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(403);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Invalid state parameter (CSRF detected)",
        code: "AUTH_STATE_INVALID",
      });
    });

    it("should return 403 when state param does not match stored state", async () => {
      mockReq.body = { code: "auth_code", state: "wrong_state" };
      mockReq.cookies = { twitch_auth_state: "correct_state" };

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(403);
    });

    it("should clear state cookie on valid state match", async () => {
      mockReq.body = { code: "auth_code", state: "same_state" };
      mockReq.cookies = { twitch_auth_state: "same_state" };

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(clearCookieMock).toHaveBeenCalledWith("twitch_auth_state");
    });

    it("should return 400 when redirectUri is not in allowed list", async () => {
      mockReq.body = { code: "auth_code", redirectUri: "https://evil.example.com/callback" };
      mockReq.cookies = {};

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Invalid redirectUri",
        code: "AUTH_REDIRECT_URI_INVALID",
      });
    });

    it("should pass redirectUri to handleStreamerTwitchCallback when valid", async () => {
      // 以程式實際採用的設定為準（config/env 在未設定時預設 localhost:3000，不是 3001）
      const allowedUri = env.twitchRedirectUri;
      mockReq.body = { code: "auth_code", redirectUri: allowedUri };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(AuthService.handleStreamerTwitchCallback).toHaveBeenCalledWith(
        "auth_code",
        expect.any(String)
      );
    });

    it("should allow malformed redirectUri after trim when configured in allow list", async () => {
      const previousAllowed = process.env.TWITCH_ALLOWED_REDIRECT_URIS;
      process.env.TWITCH_ALLOWED_REDIRECT_URIS = "not-a-url";
      mockReq.body = { code: "auth_code", redirectUri: "  not-a-url  " };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(AuthService.handleStreamerTwitchCallback).toHaveBeenCalledWith(
        "auth_code",
        "  not-a-url  "
      );
      process.env.TWITCH_ALLOWED_REDIRECT_URIS = previousAllowed;
    });

    it("should return 500 on generic service error", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(
        new Error("Service error")
      );
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(false);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Token exchange failed",
        code: "AUTH_EXCHANGE_FAILED",
      });
    });

    // 第 6 輪審查 CN：Twitch 回 code 無效/過期/已用不是伺服器錯誤。
    // 第 6 輪審查 CO：僅限 token 端點 400 + "Invalid authorization code"。
    it("should return 400 INVALID_GRANT and log warn when token endpoint rejects code", async () => {
      mockReq.body = { code: "used_code" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue({
        message: "Request failed with status code 400",
        code: "ERR_BAD_REQUEST",
        isAxiosError: true,
        config: { url: "https://id.twitch.tv/oauth2/token" },
        response: { status: 400, data: { status: 400, message: "Invalid authorization code" } },
      });
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_GRANT" }));
      expect(authLogger.warn).toHaveBeenCalledWith(
        "Twitch Exchange Invalid Grant",
        expect.objectContaining({ statusCode: 400 })
      );
      expect(authLogger.error).not.toHaveBeenCalled();
    });

    // 第 6 輪審查 FA：登入與刪帳競態回 409 ACCOUNT_STATE_CHANGED，log warn
    it("should return 409 when account state changed during login", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      const stateError = new AuthService.LoginAccountStateError();
      (stateError as { code?: string }).code = "ACCOUNT_STATE_CHANGED";
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(stateError);
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(false);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(409);
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({ code: "ACCOUNT_STATE_CHANGED" })
      );
      expect(authLogger.warn).toHaveBeenCalledWith(
        "Twitch Exchange Account State Changed",
        expect.anything()
      );
      expect(authLogger.error).not.toHaveBeenCalled();
    });

    // 第 6 輪審查 CO：設定錯誤類 400/401 不能被歸成 code 過期，需 error log + 500。
    it.each([
      {
        name: "token endpoint 400 redirect_uri mismatch",
        status: 400,
        url: "https://id.twitch.tv/oauth2/token",
        data: { status: 400, message: "Parameter redirect_uri does not match registered URI" },
      },
      {
        name: "token endpoint 400 invalid client",
        status: 400,
        url: "https://id.twitch.tv/oauth2/token",
        data: { status: 400, message: "invalid client" },
      },
      {
        name: "userinfo 401",
        status: 401,
        url: "https://api.twitch.tv/helix/users",
        data: { error: "Unauthorized", status: 401, message: "Invalid OAuth token" },
      },
      {
        name: "userinfo 400 with invalid authorization code message",
        status: 400,
        url: "https://api.twitch.tv/helix/users",
        data: { status: 400, message: "Invalid authorization code" },
      },
    ])("should return 500 and log error for $name", async ({ status, url, data }) => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue({
        message: `Request failed with status code ${status}`,
        code: "ERR_BAD_REQUEST",
        isAxiosError: true,
        config: { url },
        response: { status, data },
      });
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(jsonMock).not.toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_GRANT" }));
      expect(authLogger.error).toHaveBeenCalledWith(
        "Twitch Exchange Error",
        expect.objectContaining({ statusCode: status })
      );
      expect(authLogger.warn).not.toHaveBeenCalledWith(
        "Twitch Exchange Invalid Grant",
        expect.anything()
      );
    });

    it("should still return 500 when Twitch responds 5xx", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue({
        message: "Request failed with status code 503",
        code: "ERR_BAD_RESPONSE",
        isAxiosError: true,
        response: { status: 503, data: {} },
      });
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(authLogger.error).toHaveBeenCalledWith("Twitch Exchange Error", expect.anything());
    });

    it("should return 504 on timeout axios error", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      const timeoutError = {
        message: "timeout of 5000ms exceeded",
        code: "ECONNABORTED",
        isAxiosError: true,
        response: undefined,
      };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(timeoutError);
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(504);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Token exchange timeout, please retry",
        code: "AUTH_EXCHANGE_TIMEOUT",
      });
    });

    it("should return 504 on ECONNABORTED axios error", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      const connAbortedError = {
        message: "connection aborted",
        code: "ECONNABORTED",
        isAxiosError: true,
        response: undefined,
      };
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(connAbortedError);
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(504);
    });

    it("should return 504 when axios error message contains timeout", async () => {
      mockReq.body = { code: "auth_code" };
      mockReq.cookies = {};

      const timeoutError = Object.assign(new Error("socket timeout while connecting"), {
        code: "EOTHER",
        isAxiosError: true,
        response: undefined,
      });
      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockRejectedValue(timeoutError);
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(504);
    });

    it("should proceed without state check when no state cookie exists", async () => {
      mockReq.body = { code: "auth_code", state: "some_state" };
      mockReq.cookies = {};

      (AuthService.handleStreamerTwitchCallback as jest.Mock).mockResolvedValue({
        accessToken: "at",
        refreshToken: "rt",
      });

      await controller.exchange(mockReq as Request, mockRes as Response);

      expect(jsonMock).toHaveBeenCalledWith({ accessToken: "at", refreshToken: "rt" });
    });
  });

  // ============================================================
  // refresh
  // ============================================================
  describe("refresh", () => {
    it("should issue new tokens when refresh token is valid", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        userId: "u1",
        tokenType: "refresh",
      });
      (JwtUtils.signAccessToken as jest.Mock).mockReturnValue("at2");
      (JwtUtils.signRefreshToken as jest.Mock).mockReturnValue("rt2");

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(cookieMock).toHaveBeenCalledWith("auth_token", "at2", expect.any(Object));
      expect(jsonMock).toHaveBeenCalledWith({ message: "refreshed" });
    });

    it("should return 401 when refresh token is missing", async () => {
      mockReq.cookies = {};
      await controller.refresh(mockReq as Request, mockRes as Response);
      expect(statusMock).toHaveBeenCalledWith(401);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Missing refresh token",
        code: "AUTH_REFRESH_TOKEN_MISSING",
      });
    });

    it("should return 401 when refresh token is invalid", async () => {
      mockReq.cookies = { refresh_token: "bad_token" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(null);
      await controller.refresh(mockReq as Request, mockRes as Response);
      expect(statusMock).toHaveBeenCalledWith(401);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Invalid refresh token",
        code: "AUTH_REFRESH_TOKEN_INVALID",
      });
    });

    it("should return 401 when viewer not found in DB", async () => {
      mockReq.cookies = { refresh_token: "valid_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        viewerId: "viewer-missing",
        tokenVersion: 1,
        tokenType: "refresh",
      });
      (ViewerAuthSnapshotService.getViewerAuthSnapshotById as jest.Mock).mockResolvedValue(null);

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(401);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "User not found",
        code: "AUTH_USER_NOT_FOUND",
      });
    });

    it("should return 401 and clear cookies when tokenVersion is mismatched (invalidated token)", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        viewerId: "viewer-1",
        tokenVersion: 0, // stale version
        tokenType: "refresh",
      });
      (ViewerAuthSnapshotService.getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({
        id: "viewer-1",
        twitchUserId: "twitch-1",
        tokenVersion: 1, // DB has newer version
        consentedAt: null,
        consentVersion: 1,
        isAnonymized: false,
      });

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(ViewerAuthSnapshotService.invalidateViewerAuthSnapshot).toHaveBeenCalledWith(
        "viewer-1",
        "twitch-1"
      );
      expect(statusMock).toHaveBeenCalledWith(401);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Token has been invalidated",
        code: "AUTH_TOKEN_INVALIDATED",
      });
      // Cookies should be cleared
      expect(cookieMock).toHaveBeenCalledWith("auth_token", "deleted", expect.any(Object));
      expect(cookieMock).toHaveBeenCalledWith("refresh_token", "deleted", expect.any(Object));
    });

    it("should skip tokenVersion check when viewerId is absent from payload", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        // no viewerId in payload
        streamerId: "s1",
        tokenType: "refresh",
      });
      (JwtUtils.signAccessToken as jest.Mock).mockReturnValue("new_at");
      (JwtUtils.signRefreshToken as jest.Mock).mockReturnValue("new_rt");

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(ViewerAuthSnapshotService.getViewerAuthSnapshotById).not.toHaveBeenCalled();
      expect(jsonMock).toHaveBeenCalledWith({ message: "refreshed" });
    });

    it("should refresh successfully when tokenVersion matches viewer snapshot", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        viewerId: "viewer-1",
        tokenVersion: 1,
        tokenType: "refresh",
      });
      (ViewerAuthSnapshotService.getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({
        id: "viewer-1",
        twitchUserId: "twitch-1",
        tokenVersion: 1,
        consentedAt: null,
        consentVersion: 1,
        isAnonymized: false,
      });
      (JwtUtils.signAccessToken as jest.Mock).mockReturnValue("new_at");
      (JwtUtils.signRefreshToken as jest.Mock).mockReturnValue("new_rt");

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(ViewerAuthSnapshotService.invalidateViewerAuthSnapshot).not.toHaveBeenCalled();
      expect(jsonMock).toHaveBeenCalledWith({ message: "refreshed" });
    });

    it("should strip tokenType from payload before signing new tokens", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        userId: "u1",
        tokenType: "refresh",
        someOtherField: "value",
      });
      (JwtUtils.signAccessToken as jest.Mock).mockReturnValue("at2");
      (JwtUtils.signRefreshToken as jest.Mock).mockReturnValue("rt2");

      await controller.refresh(mockReq as Request, mockRes as Response);

      // signAccessToken should NOT have tokenType in its argument
      const signAccessArgs = (JwtUtils.signAccessToken as jest.Mock).mock.calls[0][0];
      expect(signAccessArgs).not.toHaveProperty("tokenType");
    });

    it("should strip iat/exp/nbf registered claims from payload before signing", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        viewerId: "viewer-1",
        twitchUserId: "twitch-1",
        tokenVersion: 1,
        tokenType: "refresh",
        iat: 1700000000,
        exp: 1700604800,
        nbf: 1700000000,
      });
      (JwtUtils.signAccessToken as jest.Mock).mockReturnValue("at2");
      (JwtUtils.signRefreshToken as jest.Mock).mockReturnValue("rt2");

      await controller.refresh(mockReq as Request, mockRes as Response);

      const signAccessArgs = (JwtUtils.signAccessToken as jest.Mock).mock.calls[0][0];
      const signRefreshArgs = (JwtUtils.signRefreshToken as jest.Mock).mock.calls[0][0];
      for (const args of [signAccessArgs, signRefreshArgs]) {
        expect(args).not.toHaveProperty("iat");
        expect(args).not.toHaveProperty("exp");
        expect(args).not.toHaveProperty("nbf");
        expect(args).toMatchObject({ viewerId: "viewer-1", tokenVersion: 1 });
      }
      expect(cookieMock).toHaveBeenCalledWith("auth_token", "at2", expect.any(Object));
      expect(cookieMock).toHaveBeenCalledWith("refresh_token", "rt2", expect.any(Object));
      expect(jsonMock).toHaveBeenCalledWith({ message: "refreshed" });
    });

    it("should re-sign a real decoded refresh token (with iat/exp) using actual jwt utils", async () => {
      const actualJwt = jest.requireActual<typeof JwtUtils>("../../../utils/jwt.utils");
      const oldRefresh = actualJwt.signRefreshToken({
        viewerId: "viewer-1",
        twitchUserId: "twitch-1",
        displayName: "Viewer One",
        role: "viewer",
        tokenVersion: 1,
      });
      const decoded = actualJwt.verifyRefreshToken(oldRefresh);
      expect(decoded).toHaveProperty("iat");
      expect(decoded).toHaveProperty("exp");

      // Guard: jsonwebtoken refuses to re-sign a payload that still carries `exp`,
      // which is exactly what the refresh handler used to do.
      const { tokenType: _tokenType, ...withClaims } = decoded!;
      expect(() => actualJwt.signAccessToken(withClaims)).toThrow(/exp/);

      mockReq.cookies = { refresh_token: oldRefresh };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue(decoded);
      (JwtUtils.signAccessToken as jest.Mock).mockImplementationOnce(actualJwt.signAccessToken);
      (JwtUtils.signRefreshToken as jest.Mock).mockImplementationOnce(actualJwt.signRefreshToken);

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(statusMock).not.toHaveBeenCalled();
      expect(jsonMock).toHaveBeenCalledWith({ message: "refreshed" });

      const cookieValue = (name: string): string =>
        cookieMock.mock.calls.find(([cookieName]) => cookieName === name)?.[1];
      const newAccess = actualJwt.verifyAccessToken(cookieValue("auth_token"));
      const newRefresh = actualJwt.verifyRefreshToken(cookieValue("refresh_token"));
      expect(newAccess).toMatchObject({ viewerId: "viewer-1", tokenVersion: 1 });
      expect(newRefresh).toMatchObject({ viewerId: "viewer-1", tokenVersion: 1 });
      expect(newAccess!.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    });

    it("should return 500 JSON and not set cookies when signing fails", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        streamerId: "s1",
        tokenType: "refresh",
      });
      (JwtUtils.signAccessToken as jest.Mock).mockImplementationOnce(() => {
        throw new Error("Bad options.expiresIn option the payload already has an exp property");
      });

      // Must resolve (not reject) so Express never sees an unhandled rejection
      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Failed to refresh token",
        code: "AUTH_REFRESH_FAILED",
      });
      expect(cookieMock).not.toHaveBeenCalled();
      expect(authLogger.error).toHaveBeenCalledWith(
        "Token Refresh Error",
        expect.objectContaining({ errorName: "Error" })
      );
    });

    it("should return 500 JSON when the viewer snapshot lookup fails", async () => {
      mockReq.cookies = { refresh_token: "old_rt" };
      (JwtUtils.verifyRefreshToken as jest.Mock).mockReturnValue({
        viewerId: "viewer-1",
        tokenVersion: 1,
        tokenType: "refresh",
      });
      (ViewerAuthSnapshotService.getViewerAuthSnapshotById as jest.Mock).mockRejectedValueOnce(
        new Error("db down")
      );

      await controller.refresh(mockReq as Request, mockRes as Response);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(jsonMock).toHaveBeenCalledWith({
        error: "Failed to refresh token",
        code: "AUTH_REFRESH_FAILED",
      });
      expect(JwtUtils.signAccessToken).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // clearAuthCookies (exported standalone function)
  // ============================================================
  describe("clearAuthCookies", () => {
    it("should set both cookies to deleted with maxAge -1", () => {
      clearAuthCookies(mockRes as Response);

      expect(cookieMock).toHaveBeenCalledWith(
        "auth_token",
        "deleted",
        expect.objectContaining({ maxAge: -1 })
      );
      expect(cookieMock).toHaveBeenCalledWith(
        "refresh_token",
        "deleted",
        expect.objectContaining({ maxAge: -1 })
      );
    });
  });

  // ============================================================
  // AUTH_COOKIE_OPTIONS (exported constant)
  // ============================================================
  describe("AUTH_COOKIE_OPTIONS", () => {
    it("should have expected base properties", () => {
      expect(AUTH_COOKIE_OPTIONS).toMatchObject({
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      });
    });
  });
});
