import type { NextFunction, Response } from "express";

import type { ExtensionAuthRequest } from "../extension.middleware";
import { extensionAuthMiddleware } from "../extension.middleware";
import { verifyExtensionToken } from "../../../utils/jwt.utils";
import { getViewerAuthSnapshotById } from "../../../services/viewer-auth-snapshot.service";
import { logger } from "../../../utils/logger";

jest.mock("../../../utils/jwt.utils", () => ({
  verifyExtensionToken: jest.fn(),
}));

jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
}));

jest.mock("../../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

function makeReq(overrides: Partial<ExtensionAuthRequest> = {}): ExtensionAuthRequest {
  return {
    headers: {},
    ...overrides,
  } as ExtensionAuthRequest;
}

function makeRes(): Response {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  } as unknown as Response;

  (res.status as jest.Mock).mockReturnValue(res);

  return res;
}

describe("extension.middleware", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when authorization header is missing", async () => {
    const req = makeReq({ headers: {} });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Missing authorization header",
      code: "UNAUTHORIZED",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when authorization header is not Bearer", async () => {
    const req = makeReq({ headers: { authorization: "Token abc" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Missing authorization header",
      code: "UNAUTHORIZED",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when bearer token is empty", async () => {
    const req = makeReq({ headers: { authorization: "Bearer " } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Invalid token format",
      code: "AUTH_TOKEN_INVALID",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when extension token is invalid", async () => {
    (verifyExtensionToken as jest.Mock).mockReturnValue(null);

    const req = makeReq({ headers: { authorization: "Bearer invalid-token" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(verifyExtensionToken).toHaveBeenCalledWith("invalid-token");
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Invalid or expired extension token",
      code: "AUTH_TOKEN_INVALID",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when viewer is not found", async () => {
    (verifyExtensionToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-1",
      tokenVersion: 2,
    });
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue(null);

    const req = makeReq({ headers: { authorization: "Bearer valid-token" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(getViewerAuthSnapshotById).toHaveBeenCalledWith("viewer-1");
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Viewer not found",
      code: "AUTH_USER_NOT_FOUND",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when token version does not match", async () => {
    (verifyExtensionToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-1",
      tokenVersion: 1,
    });
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({ tokenVersion: 2 });

    const req = makeReq({ headers: { authorization: "Bearer valid-token" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Token has been invalidated",
      code: "AUTH_TOKEN_INVALIDATED",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("attaches extensionUser and calls next on success", async () => {
    (verifyExtensionToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-2",
      tokenVersion: 3,
    });
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({
      tokenVersion: 3,
      collectionPaused: false,
      consentedAt: new Date(),
      consentVersion: 2,
    });

    const req = makeReq({ headers: { authorization: "Bearer good-token" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(req.extensionUser).toEqual({ viewerId: "viewer-2", collectionPaused: false });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  // 三種停收原因都要在入站時標成 paused：只靠 flush 過濾會先回成功再
  // 無聲丟棄，擴充功能彈窗不會標示未記錄。沒有設定列＝預設全開。
  it.each([
    ["collection is paused", { collectionPaused: true }, true],
    ["consent is missing", { consentedAt: null, consentVersion: null }, true],
    ["daily watch time is turned off", { privacyConsent: { collectDailyWatchTime: false } }, true],
    ["daily watch time is turned on", { privacyConsent: { collectDailyWatchTime: true } }, false],
    ["there is no privacy settings row", { privacyConsent: null }, false],
  ])("treats heartbeats as paused or not when %s", async (_label, overrides, expected) => {
    (verifyExtensionToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-2",
      tokenVersion: 3,
    });
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({
      tokenVersion: 3,
      collectionPaused: false,
      consentedAt: new Date(),
      consentVersion: 2,
      privacyConsent: { collectDailyWatchTime: true },
      ...overrides,
    });

    const req = makeReq({ headers: { authorization: "Bearer good-token" } });
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, makeRes(), next);

    expect(req.extensionUser).toEqual({ viewerId: "viewer-2", collectionPaused: expected });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("returns 500 when an unexpected error occurs", async () => {
    (verifyExtensionToken as jest.Mock).mockImplementation(() => {
      throw new Error("unexpected");
    });

    const req = makeReq({ headers: { authorization: "Bearer boom-token" } });
    const res = makeRes();
    const next = jest.fn() as NextFunction;

    await extensionAuthMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Authentication error",
      code: "INTERNAL_ERROR",
    });
    expect(next).not.toHaveBeenCalled();
    // catch 必須留 log
    expect(logger.error).toHaveBeenCalledWith(
      "ExtensionAuth",
      "extensionAuthMiddleware failed",
      expect.any(Error)
    );
  });
});
