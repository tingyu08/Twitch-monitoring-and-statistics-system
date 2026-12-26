import { test, expect } from "@playwright/test";

// 第 6 輪審查 CI：所有頁面都要禁止被 iframe 嵌入（防點擊劫持）。
test.describe("Security headers", () => {
  for (const path of ["/", "/zh-TW", "/en/dashboard/viewer"]) {
    test(`forbids framing on ${path}`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      const headers = response.headers();

      expect(headers["x-frame-options"]).toBe("DENY");
      const csp = headers["content-security-policy"] ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      // UB：完整 CSP 指令（dev 版含 unsafe-eval，production 字串由 csp 單元測試驗）
      expect(csp).toContain("default-src 'self'");
      // AEB 哨兵：E2E_PROD=1（CI 與 nightly）必須真的跑正式建置，
      // prod CSP 不含 dev HMR 用的 unsafe-eval；含了代表測到 dev server。
      if (process.env.E2E_PROD === "1") {
        expect(csp).not.toContain("'unsafe-eval'");
      }
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      // WB（SEC-1）：inline event handler 與 media 全擋
      expect(csp).toContain("script-src-attr 'none'");
      expect(csp).toContain("media-src 'none'");
      // WR（SEC-1）：nonce + strict-dynamic 以 Report-Only 先行，強制版不變
      const reportOnly = headers["content-security-policy-report-only"] ?? "";
      expect(reportOnly).toMatch(
        /script-src 'self' 'nonce-[A-Za-z0-9+/=_-]{22,}' 'strict-dynamic'/
      );
      expect(reportOnly).toContain("script-src-attr 'none'");
    });
  }

  // WR（SEC-1）：最脆弱的是 request header → Next 把 nonce 套進 HTML 這段，
  // 取同一個 200 回應比對每個 <script> 的 nonce 與 header 一致。
  test("report-only nonce matches HTML script nonces and differs per request", async ({
    request,
  }) => {
    const first = await request.get("/en");
    expect(first.status()).toBe(200);
    const reportOnly = first.headers()["content-security-policy-report-only"] ?? "";
    const headerNonce = reportOnly.match(/'nonce-([A-Za-z0-9+/=_-]+)'/)?.[1];
    expect(headerNonce).toBeTruthy();

    const html = await first.text();
    const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toContain(`nonce="${headerNonce}"`);
    }

    const second = await request.get("/en");
    const secondNonce = (second.headers()["content-security-policy-report-only"] ?? "").match(
      /'nonce-([A-Za-z0-9+/=_-]+)'/
    )?.[1];
    expect(secondNonce).toBeTruthy();
    expect(secondNonce).not.toBe(headerNonce);
  });

  // WR（SEC-1）：/auth/error 繞過 next-intl 但仍要有 Report-Only
  test("report-only present on /auth/error", async ({ request }) => {
    const response = await request.get("/auth/error", { maxRedirects: 0 });
    const reportOnly = response.headers()["content-security-policy-report-only"] ?? "";
    expect(reportOnly).toMatch(/'nonce-[A-Za-z0-9+/=_-]{22,}' 'strict-dynamic'/);
  });
});
