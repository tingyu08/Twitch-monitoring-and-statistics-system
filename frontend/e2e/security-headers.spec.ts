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
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      // WB（SEC-1）：inline event handler 與 media 全擋
      expect(csp).toContain("script-src-attr 'none'");
      expect(csp).toContain("media-src 'none'");
    });
  }
});
