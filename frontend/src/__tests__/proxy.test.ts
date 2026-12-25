/**
 * @jest-environment node
 *
 * 第 6 輪審查 WR（SEC-1）：proxy 產生每請求 nonce 並送 Report-Only CSP；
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
  return match[1];
}

describe("proxy CSP nonce (WR)", () => {
  beforeEach(() => {
    mockIntlMiddleware.mockClear();
  });

  it("一般路徑：Report-Only 含 nonce + strict-dynamic，x-nonce 與 header 一致", () => {
    const request = new NextRequest("https://example.com/en");
    const response = proxy(request);

    const reportOnly = response.headers.get("content-security-policy-report-only") ?? "";
    expect(reportOnly).toContain("'strict-dynamic'");
    expect(reportOnly).toContain("script-src-attr 'none'");
    const nonce = nonceOf(reportOnly);
    expect(nonce.length).toBeGreaterThanOrEqual(22);
    // layout/next-themes/GA 靠 x-nonce；Next 靠 request 的 report-only header
    expect(request.headers.get("x-nonce")).toBe(nonce);
    expect(request.headers.get("content-security-policy-report-only")).toBe(reportOnly);
    expect(mockIntlMiddleware).toHaveBeenCalledTimes(1);
  });

  it("清掉外來 content-security-policy request header（Next 優先讀它找 nonce）", () => {
    const request = new NextRequest("https://example.com/en", {
      headers: { "content-security-policy": "script-src 'nonce-AAAAAAAAAAAAAAAAAAAAAA'" },
    });
    proxy(request);
    expect(request.headers.get("content-security-policy")).toBeNull();
  });

  it("每請求 nonce 不同", () => {
    const first = proxy(new NextRequest("https://example.com/en"));
    const second = proxy(new NextRequest("https://example.com/en"));
    const firstNonce = nonceOf(first.headers.get("content-security-policy-report-only") ?? "");
    const secondNonce = nonceOf(second.headers.get("content-security-policy-report-only") ?? "");
    expect(firstNonce).not.toBe(secondNonce);
  });

  it("/auth/error 繞過 next-intl（避免改寫成 /zh-TW/auth/error）但仍帶 Report-Only", () => {
    const request = new NextRequest("https://example.com/auth/error");
    const response = proxy(request);

    expect(mockIntlMiddleware).not.toHaveBeenCalled();
    const reportOnly = response.headers.get("content-security-policy-report-only") ?? "";
    expect(request.headers.get("x-nonce")).toBe(nonceOf(reportOnly));
  });

  it("matcher 涵蓋 /auth/error", () => {
    expect(config.matcher).toContain("/auth/error");
  });
});
