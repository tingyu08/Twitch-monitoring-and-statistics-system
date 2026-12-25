jest.mock("express-rate-limit", () => ({
  __esModule: true,
  default: jest.fn((config: unknown) => config),
  ipKeyGenerator: jest.fn((ip: string) => `ip:${ip}`),
}));

jest.mock("../../../utils/rate-limit-store", () => ({
  createRateLimitStore: jest.fn(() => undefined),
}));

jest.mock("../../../utils/jwt.utils", () => ({
  verifyTokenForRateLimitKey: jest.fn(),
}));

import type { Request } from "express";
import { createHmac } from "crypto";
import {
  getApiRateLimitKey,
  getExchangeRateLimitKey,
  getRefreshRateLimitKey,
} from "../auth-rate-limit";
import { verifyTokenForRateLimitKey } from "../../../utils/jwt.utils";

function makeReq(cookies: Record<string, string>, ip = "203.0.113.10"): Request {
  return { cookies, ip } as unknown as Request;
}

describe("auth rate limit keys (round 5 AI-1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("keys authenticated API traffic by viewer session, including tokenVersion", () => {
    (verifyTokenForRateLimitKey as jest.Mock).mockReturnValue({
      viewerId: "viewer-1",
      tokenVersion: 3,
    });

    expect(getApiRateLimitKey(makeReq({ auth_token: "valid" }))).toBe("viewer:viewer-1:v3");
  });

  it("falls back to IP for missing or forged access tokens", () => {
    (verifyTokenForRateLimitKey as jest.Mock).mockReturnValue(null);

    expect(getApiRateLimitKey(makeReq({}))).toBe("ip:203.0.113.10");
    expect(getApiRateLimitKey(makeReq({ auth_token: "forged" }))).toBe("ip:203.0.113.10");
  });

  it("keys refresh traffic by the verified refresh session", () => {
    (verifyTokenForRateLimitKey as jest.Mock).mockReturnValue({
      viewerId: "viewer-2",
      tokenVersion: 7,
    });

    expect(getRefreshRateLimitKey(makeReq({ refresh_token: "valid" }))).toBe("viewer:viewer-2:v7");
  });

  it("falls back to IP for invalid refresh tokens", () => {
    (verifyTokenForRateLimitKey as jest.Mock).mockReturnValue(null);

    expect(getRefreshRateLimitKey(makeReq({ refresh_token: "forged" }))).toBe("ip:203.0.113.10");
  });
});

// 第 6 輪審查 VH：exchange 限流 key 以 HMAC 驗證過的客戶端 IP 計數，
// 避免 Vercel 共用 egress IP 額度被匿名者耗盡擋正常登入。
describe("exchange rate limit key (VH)", () => {
  const originalSecret = process.env.EXCHANGE_CLIENT_IP_SECRET;
  const clientIp = "198.51.100.23";
  const sign = (ip: string, secret = "test-secret") =>
    createHmac("sha256", secret).update(ip).digest("hex");
  const makeExchangeReq = (headers: Record<string, string>) =>
    ({ cookies: {}, ip: "203.0.113.10", headers }) as unknown as Request;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.EXCHANGE_CLIENT_IP_SECRET;
    } else {
      process.env.EXCHANGE_CLIENT_IP_SECRET = originalSecret;
    }
  });

  it("keys by client IP when the HMAC signature verifies", () => {
    process.env.EXCHANGE_CLIENT_IP_SECRET = "test-secret";
    expect(
      getExchangeRateLimitKey(
        makeExchangeReq({
          "x-exchange-client-ip": clientIp,
          "x-exchange-client-ip-signature": sign(clientIp),
        })
      )
    ).toBe(`ip:${clientIp}`);
  });

  it("falls back to req.ip for forged signature, invalid IP, or missing secret", () => {
    process.env.EXCHANGE_CLIENT_IP_SECRET = "test-secret";
    expect(
      getExchangeRateLimitKey(
        makeExchangeReq({
          "x-exchange-client-ip": clientIp,
          "x-exchange-client-ip-signature": sign(clientIp, "wrong-secret"),
        })
      )
    ).toBe("ip:203.0.113.10");
    expect(
      getExchangeRateLimitKey(
        makeExchangeReq({
          "x-exchange-client-ip": "not-an-ip",
          "x-exchange-client-ip-signature": sign("not-an-ip"),
        })
      )
    ).toBe("ip:203.0.113.10");
    delete process.env.EXCHANGE_CLIENT_IP_SECRET;
    expect(
      getExchangeRateLimitKey(
        makeExchangeReq({
          "x-exchange-client-ip": clientIp,
          "x-exchange-client-ip-signature": sign(clientIp),
        })
      )
    ).toBe("ip:203.0.113.10");
  });
});
