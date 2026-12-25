/**
 * 第 6 輪審查 UB：CSP 純函式測試（e2e 只看得到 dev header，production 字串在此驗）。
 */
const { buildCsp, buildSecurityHeaders } = require("../../../csp.js") as {
  buildCsp: (opts: { isDev?: boolean; backendUrl?: string | null; gaId?: string | null }) => string;
  buildSecurityHeaders: (opts?: {
    isDev?: boolean;
    backendUrl?: string | null;
    gaId?: string | null;
  }) => { key: string; value: string }[];
};

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp.split("; ").map((part) => {
      const [name, ...values] = part.split(" ");
      return [name, values];
    })
  );
}

describe("buildCsp (UB)", () => {
  it("production：無 unsafe-eval、無裸萬用、含 wss 後端、無 GA 時不含 Google 網域", () => {
    const csp = buildCsp({ backendUrl: "https://api.example.com" });
    const d = directives(csp);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/(^|\s)(\*|https:)(\s|;|$)/);
    expect(d.get("connect-src")).toContain("https://api.example.com");
    expect(d.get("connect-src")).toContain("wss://api.example.com");
    expect(csp).not.toContain("google");
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("frame-src")).toEqual(["'none'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'self'"]);
  });

  // 第 6 輪審查 WB（SEC-1）：nonce 未上之前先擋 inline event handler 與 media；
  // 有無 GA、dev/production 都要有（dev HMR 也不用 inline handler）
  it("WB：script-src-attr/media-src 全擋，各變體一致", () => {
    for (const opts of [{}, { gaId: "G-TEST" }, { isDev: true }]) {
      const d = directives(buildCsp(opts));
      expect(d.get("script-src-attr")).toEqual(["'none'"]);
      expect(d.get("media-src")).toEqual(["'none'"]);
    }
  });

  it("有 GA ID 才放行 Google 網域", () => {
    const d = directives(buildCsp({ gaId: "G-TEST" }));
    expect(d.get("script-src")).toContain("https://www.googletagmanager.com");
    expect(d.get("connect-src")).toContain("https://*.google-analytics.com");
  });

  it("dev：unsafe-eval 與 localhost 後端", () => {
    const d = directives(buildCsp({ isDev: true }));
    expect(d.get("script-src")).toContain("'unsafe-eval'");
    expect(d.get("connect-src")).toContain("ws://localhost:4000");
  });

  it("backendUrl 無效時不產生壞 origin", () => {
    const csp = buildCsp({ backendUrl: "not a url" });
    expect(csp).not.toContain("not a url");
    expect(directives(csp).get("connect-src")).toEqual(["'self'"]);
  });
});

// 第 6 輪審查 VR（SEC-8）：next.config 全站標頭清單
describe("buildSecurityHeaders (VR)", () => {
  it("含 nosniff / Referrer-Policy / Permissions-Policy 與既有標頭", () => {
    const headers = buildSecurityHeaders({ backendUrl: "https://api.example.com" });
    const byKey = new Map(headers.map((h) => [h.key, h.value]));

    expect(byKey.get("X-Frame-Options")).toBe("DENY");
    expect(byKey.get("Content-Security-Policy")).toBe(
      buildCsp({ backendUrl: "https://api.example.com" })
    );
    expect(byKey.get("X-Content-Type-Options")).toBe("nosniff");
    expect(byKey.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    const permissions = byKey.get("Permissions-Policy") ?? "";
    for (const feature of ["camera", "microphone", "geolocation", "payment", "usb"]) {
      expect(permissions).toContain(`${feature}=()`);
    }
    // 標頭 key 不重複（重複時 Next 只送一份，會默默蓋掉）
    expect(new Set(headers.map((h) => h.key)).size).toBe(headers.length);
  });
});
