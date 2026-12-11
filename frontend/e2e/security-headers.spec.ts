import { test, expect } from "@playwright/test";

// 第 6 輪審查 CI：所有頁面都要禁止被 iframe 嵌入（防點擊劫持）。
test.describe("Security headers", () => {
  for (const path of ["/", "/zh-TW", "/en/dashboard/viewer"]) {
    test(`forbids framing on ${path}`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      const headers = response.headers();

      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    });
  }
});
