import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";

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

  // 強制後真瀏覽器不得有 script 類違規。探針分工：首頁本身零違規
  // 與 parser 插入的 inline script 被擋分開驗，混在一起計數會讓
  // 「探針沒生效 + 首頁剛好一個真違規」假綠。
  // 注意 strict-dynamic 下非 parser 插入的 script 會被信任：
  // 用 evaluate 動態建立 inline script 探針會合法執行、零違規，
  // 測不到 script-src，探針必須是 parser 插入或 inline handler。
  async function installViolationListener(page: Page) {
    await page.addInitScript(() => {
      const violations: string[] = [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations = violations;
      document.addEventListener("securitypolicyviolation", (event) => {
        violations.push(`${event.effectiveDirective}:${event.blockedURI}`);
      });
    });
  }

  function readViolations(page: Page): Promise<string[]> {
    return page.evaluate(
      () => (window as unknown as { __cspViolations: string[] }).__cspViolations
    );
  }

  // 未 mock 時首頁停在 session 載入中，零違規只驗到載入畫面；
  // mock 401 讓登入鈕出現、完整首頁渲染後才判定。
  async function mockUnauthenticated(page: Page) {
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Unauthorized", code: "UNAUTHORIZED" }),
      });
    });
  }

  test("no script CSP violations in browser on home page", async ({ page }) => {
    await installViolationListener(page);
    await mockUnauthenticated(page);
    await page.goto("/en");
    await expect(page.getByRole("button", { name: /Viewer sign-in/i })).toBeVisible();
    // 斷言「沒有發生」必須給觀察窗，等晚到的違規浮現
    await page.waitForTimeout(500);
    // 故意觸發 inline handler 確認監聽有效（script-src-attr 'none'
    // 必擋），否則零違規可能只是監聽壞掉
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.setAttribute("onclick", "window.__cspAttrProbe = true");
      document.body.appendChild(button);
      button.click();
    });
    // 只有故意觸發的這一筆：監聽有效，且首頁本身零違規
    await expect
      .poll(() => readViolations(page))
      .toEqual([expect.stringMatching(/^script-src-attr:/)]);
    const attrProbe = await page.evaluate(
      () => (window as unknown as { __cspAttrProbe?: boolean }).__cspAttrProbe
    );
    expect(attrProbe).toBeUndefined();
  });

  // 反射/儲存型 XSS 的形狀：HTML 裡 parser 插入的無 nonce inline
  // script 必須被 script-src 擋下並產生違規。
  test("parser-inserted inline script is blocked by CSP", async ({ page }) => {
    await installViolationListener(page);
    await mockUnauthenticated(page);
    await page.route(
      (url) => url.pathname === "/en",
      async (route) => {
        if (!route.request().isNavigationRequest()) {
          await route.fallback();
          return;
        }
        const response = await route.fetch();
        // fetch 已解壓 body，舊的 encoding/length 標頭不會重算，
        // 沿用會讓瀏覽器誤判長度或重複解壓，必須濾掉
        const drop = new Set(["content-encoding", "content-length", "transfer-encoding"]);
        const headers = Object.fromEntries(
          Object.entries(response.headers()).filter(([name]) => !drop.has(name))
        );
        // 插在 </body> 前：body 開頭是主題初始化 script，
        // 探針插那裡會被 hydration 認領；串流結尾的 </body> 唯一
        const body = (await response.text()).replace(
          "</body>",
          '<script id="csp-probe">window.__cspProbe = true</script></body>'
        );
        await route.fulfill({ response, headers, body });
      }
    );
    await page.goto("/en");
    // 探針確實進了 DOM（插入失敗時這裡先紅，不靠違規數猜）
    await expect(page.locator("#csp-probe")).toHaveCount(1);
    await expect(page.getByRole("button", { name: /Viewer sign-in/i })).toBeVisible();
    await expect
      .poll(() => readViolations(page))
      .toContainEqual(expect.stringMatching(/^script-src(-elem)?:/));
    const probe = await page.evaluate(
      () => (window as unknown as { __cspProbe?: boolean }).__cspProbe
    );
    expect(probe).toBeUndefined();
  });
});
