/**
 * @jest-environment node
 *
 * proxy 產生每請求 nonce 並送強制 CSP；
 * next-intl middleware mock 掉，只驗 nonce 注入與 /auth/error 繞行。
 */
import { NextRequest, NextResponse } from "next/server";

const mockIntlMiddleware = jest.fn((request: NextRequest) =>
  NextResponse.next({ request: { headers: request.headers } })
);

jest.mock("next-intl/middleware", () => () => mockIntlMiddleware);

import proxy, { config } from "../proxy";

function nonceOf(csp: string): string {
  const match = csp.match(/'nonce-([A-Za-z0-9+/=_-]+)'/);
  if (!match) throw new Error(`CSP 無 nonce: ${csp}`);
  return match[1]!;
}

describe("proxy CSP nonce", () => {
  beforeEach(() => {
    mockIntlMiddleware.mockClear();
  });

  it("一般路徑：強制 CSP 含 nonce + strict-dynamic 且無 unsafe-inline，x-nonce 一致", () => {
    const request = new NextRequest("https://example.com/en");
    const response = proxy(request);

    const reportOnly = response.headers.get("content-security-policy") ?? "";
    expect(reportOnly).toContain("'strict-dynamic'");
    const scriptSrc = reportOnly.split("; ").find((part) => part.startsWith("script-src "));
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(reportOnly).toContain("report-uri /api/csp-report");
    expect(response.headers.get("content-security-policy-report-only")).toBeNull();
    expect(reportOnly).toContain("script-src-attr 'none'");
    const nonce = nonceOf(reportOnly);
    expect(nonce.length).toBeGreaterThanOrEqual(22);
    // layout/next-themes/GA 靠 x-nonce；Next 靠 request 的 CSP header
    expect(request.headers.get("x-nonce")).toBe(nonce);
    expect(request.headers.get("content-security-policy")).toBe(reportOnly);
    expect(mockIntlMiddleware).toHaveBeenCalledTimes(1);
  });

  it("覆寫外來 CSP request header 並清掉外來 report-only（防注入假 nonce）", () => {
    const request = new NextRequest("https://example.com/en", {
      headers: {
        "content-security-policy": "script-src 'nonce-AAAAAAAAAAAAAAAAAAAAAA'",
        "content-security-policy-report-only": "script-src 'unsafe-inline'",
      },
    });
    const response = proxy(request);
    expect(request.headers.get("content-security-policy")).toBe(
      response.headers.get("content-security-policy")
    );
    expect(request.headers.get("content-security-policy")).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
    expect(request.headers.get("content-security-policy-report-only")).toBeNull();
  });

  it("每請求 nonce 不同", () => {
    const first = proxy(new NextRequest("https://example.com/en"));
    const second = proxy(new NextRequest("https://example.com/en"));
    const firstNonce = nonceOf(first.headers.get("content-security-policy") ?? "");
    const secondNonce = nonceOf(second.headers.get("content-security-policy") ?? "");
    expect(firstNonce).not.toBe(secondNonce);
  });

  it("/auth/error 繞過 next-intl（避免改寫成 /zh-TW/auth/error）但仍帶強制 CSP", () => {
    const request = new NextRequest("https://example.com/auth/error");
    const response = proxy(request);

    expect(mockIntlMiddleware).not.toHaveBeenCalled();
    const reportOnly = response.headers.get("content-security-policy") ?? "";
    expect(request.headers.get("x-nonce")).toBe(nonceOf(reportOnly));
  });

  it("matcher 涵蓋 /auth/error、含點未知路徑與 /authors，排除 api/auth/靜態資產", () => {
    expect(config.matcher).toContain("/auth/error");
    const pattern = new RegExp(`^${config.matcher[0]}$`);
    expect(pattern.test("/foo.bar")).toBe(true);
    expect(pattern.test("/en/foo.bar")).toBe(true);
    expect(pattern.test("/authors")).toBe(true);
    expect(pattern.test("/api/auth/me")).toBe(false);
    expect(pattern.test("/auth/twitch/callback")).toBe(false);
    expect(pattern.test("/manifest.json")).toBe(false);
    expect(pattern.test("/_next/static/chunk.js")).toBe(false);
  });
});
