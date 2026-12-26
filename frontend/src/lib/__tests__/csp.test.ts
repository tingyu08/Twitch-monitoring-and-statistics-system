/**
 * 第 6 輪審查 UB：CSP 純函式測試（e2e 只看得到 dev header，production 字串在此驗）。
 */
const { buildCsp, buildReportOnlyCsp, buildSecurityHeaders } = require("../../../csp.js") as {
  buildCsp: (opts: { isDev?: boolean; backendUrl?: string | null; gaId?: string | null }) => string;
  buildReportOnlyCsp: (opts: {
    nonce: string;
    isDev?: boolean;
    backendUrl?: string | null;
    gaId?: string | null;
  }) => string;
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

  // 第 6 輪審查 ABF：img-src 精確鎖定。外部圖片直連（<img>/backgroundImage/
  // unoptimized）靠這條 CSP 在開發時就壞掉現形，image-hosts 偵測器才可
  // 不重複擋那些路徑；有人把圖片 CDN 加進 img-src 必須先重新盤點。
  it("ABF：img-src 無 GA 時恰為 self+data，有 GA 只多 Google 兩 host", () => {
    expect(directives(buildCsp({})).get("img-src")).toEqual(["'self'", "data:"]);
    expect(directives(buildCsp({ isDev: true })).get("img-src")).toEqual(["'self'", "data:"]);
    expect(directives(buildCsp({ gaId: "G-TEST" })).get("img-src")).toEqual([
      "'self'",
      "data:",
      "https://*.google-analytics.com",
      "https://*.googletagmanager.com",
    ]);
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

// 第 6 輪審查 WR（SEC-1）：nonce + strict-dynamic 的 Report-Only 版
describe("buildReportOnlyCsp (WR)", () => {
  const nonce = "dGVzdC1ub25jZS0xMjM0NTY3OA==";

  it("script-src 為 nonce + strict-dynamic、無 unsafe-inline，style 維持 unsafe-inline", () => {
    const csp = buildReportOnlyCsp({ nonce, backendUrl: "https://api.example.com" });
    const d = directives(csp);
    expect(d.get("script-src")).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    // style 不上 nonce（sonner inline <style> 不支援），維持 unsafe-inline
    expect(d.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(d.get("script-src-attr")).toEqual(["'none'"]);
    expect(d.get("media-src")).toEqual(["'none'"]);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("google");
  });

  it("除 script-src 外與強制版指令一致（GA 開/關、dev 皆然）", () => {
    for (const opts of [
      {},
      { gaId: "G-TEST" },
      { isDev: true },
      { backendUrl: "https://api.example.com", gaId: "G-TEST" },
    ]) {
      const enforced = directives(buildCsp(opts));
      const reportOnly = directives(buildReportOnlyCsp({ nonce, ...opts }));
      // AEY（#22）：Report-Only 多 report-uri 收集端點，強制版不加
      expect([...reportOnly.keys()]).toEqual([...enforced.keys(), "report-uri"]);
      expect(reportOnly.get("report-uri")).toEqual(["/api/csp-report"]);
      for (const [name, values] of enforced) {
        if (name !== "script-src") {
          expect(reportOnly.get(name)).toEqual(values);
        }
      }
    }
  });

  it("有 GA 時 script-src 不放 host（strict-dynamic + nonce 信任），connect/img 照放", () => {
    const d = directives(buildReportOnlyCsp({ nonce, gaId: "G-TEST" }));
    expect(d.get("script-src")).not.toContain("https://www.googletagmanager.com");
    expect(d.get("connect-src")).toContain("https://*.google-analytics.com");
    expect(d.get("img-src")).toContain("https://*.googletagmanager.com");
  });

  it("dev：script-src 含 unsafe-eval（HMR 需要）", () => {
    const d = directives(buildReportOnlyCsp({ nonce, isDev: true }));
    expect(d.get("script-src")).toContain("'unsafe-eval'");
    expect(d.get("script-src")).toContain(`'nonce-${nonce}'`);
  });

  it("script-src 排在 script-src-attr 之前（Next 以前綴比對找 nonce 指令）", () => {
    const csp = buildReportOnlyCsp({ nonce });
    expect(csp.indexOf("script-src ")).toBeLessThan(csp.indexOf("script-src-attr"));
  });

  it("非法 nonce throw（太短、含 header injection 字元、非字串）", () => {
    expect(() => buildReportOnlyCsp({ nonce: "short" })).toThrow();
    expect(() => buildReportOnlyCsp({ nonce: "AAAAAAAAAAAAAAAAAAAAAA\r\nX-Evil: 1" })).toThrow();
    expect(() => buildReportOnlyCsp({ nonce: "AAAAAAAAAAAAAAAAAAAAA'" })).toThrow();
    // @ts-expect-error 故意傳非字串驗 runtime 防護
    expect(() => buildReportOnlyCsp({ nonce: undefined })).toThrow();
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
    // WR：Report-Only 由 proxy 每請求產生，不在靜態清單
    expect(byKey.has("Content-Security-Policy-Report-Only")).toBe(false);
    // 標頭 key 不重複（重複時 Next 只送一份，會默默蓋掉）
    expect(new Set(headers.map((h) => h.key)).size).toBe(headers.length);
  });
});
