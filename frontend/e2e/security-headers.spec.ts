import { test, expect } from "@playwright/test";

// 所有頁面都要禁止被 iframe 嵌入（防點擊劫持）。
test.describe("Security headers", () => {
  for (const path of ["/", "/zh-TW", "/en/dashboard/viewer"]) {
    test(`forbids framing on ${path}`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      const headers = response.headers();

      expect(headers["x-frame-options"]).toBe("DENY");
      const csp = headers["content-security-policy"] ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      // 完整 CSP 指令（dev 版含 unsafe-eval，production 字串由 csp 單元測試驗）
      expect(csp).toContain("default-src 'self'");
      // 哨兵：E2E_PROD=1（CI 與 nightly）必須真的跑正式建置，
      // prod CSP 不含 dev HMR 用的 unsafe-eval；含了代表測到 dev server。
      if (process.env.E2E_PROD === "1") {
        expect(csp).not.toContain("'unsafe-eval'");
      }
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      // inline event handler 與 media 全擋
      expect(csp).toContain("script-src-attr 'none'");
      expect(csp).toContain("media-src 'none'");
      // nonce + strict-dynamic 強制執行、無 inline 允許、保留 report-uri；
      // 不再送 Report-Only，且同名 CSP 只能有一份（headers() 會合併重複值，
      // 用 headersArray 才能抓到靜態底線版與 nonce 版同時送出的假綠）。
      expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=_-]{22,}' 'strict-dynamic'/);
      const scriptSrc = csp.split("; ").find((part) => part.startsWith("script-src "));
      expect(scriptSrc).not.toContain("'unsafe-inline'");
      expect(csp).toContain("report-uri /api/csp-report");
      expect(headers["content-security-policy-report-only"]).toBeUndefined();
      const cspHeaders = response
        .headersArray()
        .filter((header) => header.name.toLowerCase() === "content-security-policy");
      expect(cspHeaders).toHaveLength(1);
    });
  }

  // 最脆弱的是 request header → Next 把 nonce 套進 HTML 這段，
  // 取同一個 200 回應比對每個 <script> 的 nonce 與 header 一致。
  test("enforced CSP nonce matches HTML script nonces and differs per request", async ({
    request,
  }) => {
    const first = await request.get("/en");
    expect(first.status()).toBe(200);
    const reportOnly = first.headers()["content-security-policy"] ?? "";
    const headerNonce = reportOnly.match(/'nonce-([A-Za-z0-9+/=_-]+)'/)?.[1];
    expect(headerNonce).toBeTruthy();

    const html = await first.text();
    const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toContain(`nonce="${headerNonce}"`);
    }

    const second = await request.get("/en");
    const secondNonce = (second.headers()["content-security-policy"] ?? "").match(
      /'nonce-([A-Za-z0-9+/=_-]+)'/
    )?.[1];
    expect(secondNonce).toBeTruthy();
    expect(secondNonce).not.toBe(headerNonce);
  });

  // /auth/error 繞過 next-intl 但仍要有強制 nonce CSP
  test("enforced nonce CSP present on /auth/error", async ({ request }) => {
    const response = await request.get("/auth/error", { maxRedirects: 0 });
    const csp = response.headers()["content-security-policy"] ?? "";
    expect(csp).toMatch(/'nonce-[A-Za-z0-9+/=_-]{22,}' 'strict-dynamic'/);
  });

  // 強制後真瀏覽器不得有 script 類違規（先故意觸發一次確認監聽有效，
  // 否則零違規可能只是監聽壞掉）。
  test("no script CSP violations in browser on home page", async ({ page }) => {
    await page.addInitScript(() => {
      const violations: string[] = [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations = violations;
      document.addEventListener("securitypolicyviolation", (event) => {
        violations.push(`${event.effectiveDirective}:${event.blockedURI}`);
      });
    });
    await page.goto("/en");
    await page.evaluate(() => {
      const script = document.createElement("script");
      script.textContent = "window.__cspProbe = true";
      document.head.appendChild(script);
    });
    await page.waitForTimeout(500);
    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations: string[] }).__cspViolations
    );
    // 故意注入的 inline script 必須被擋（監聽有效），其餘不得有違規
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/^script-src/);
  });
});
