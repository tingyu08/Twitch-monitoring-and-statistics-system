jest.mock("express-rate-limit", () => ({
  __esModule: true,
  default: jest.fn((config: unknown) => config),
  ipKeyGenerator: jest.fn((ip: string) => `ip:${ip}`),
}));

jest.mock("../../../utils/rate-limit-store", () => ({
  createRateLimitStore: jest.fn(() => undefined),
}));

jest.mock("../jwt.utils", () => ({
  verifyAccessToken: jest.fn(),
  verifyRefreshToken: jest.fn(),
}));

import type { Request } from "express";
import { getApiRateLimitKey, getRefreshRateLimitKey } from "../auth-rate-limit";
import { verifyAccessToken, verifyRefreshToken } from "../jwt.utils";

function makeReq(cookies: Record<string, string>, ip = "203.0.113.10"): Request {
  return { cookies, ip } as unknown as Request;
}

describe("auth rate limit keys (round 5 AI-1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("keys authenticated API traffic by viewer session, including tokenVersion", () => {
    (verifyAccessToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-1",
      tokenVersion: 3,
    });

    expect(getApiRateLimitKey(makeReq({ auth_token: "valid" }))).toBe("viewer:viewer-1:v3");
  });

  it("falls back to IP for missing or forged access tokens", () => {
    (verifyAccessToken as jest.Mock).mockReturnValue(null);

    expect(getApiRateLimitKey(makeReq({}))).toBe("ip:203.0.113.10");
    expect(getApiRateLimitKey(makeReq({ auth_token: "forged" }))).toBe("ip:203.0.113.10");
  });

  it("keys refresh traffic by the verified refresh session", () => {
    (verifyRefreshToken as jest.Mock).mockReturnValue({
      viewerId: "viewer-2",
      tokenVersion: 7,
    });

    expect(getRefreshRateLimitKey(makeReq({ refresh_token: "valid" }))).toBe(
      "viewer:viewer-2:v7"
    );
  });

  it("falls back to IP for invalid refresh tokens", () => {
    (verifyRefreshToken as jest.Mock).mockReturnValue(null);

    expect(getRefreshRateLimitKey(makeReq({ refresh_token: "forged" }))).toBe(
      "ip:203.0.113.10"
    );
  });
});
