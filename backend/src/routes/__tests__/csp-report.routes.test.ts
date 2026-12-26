/**
 * csp-report.routes.ts 測試
 * CSP 違規報告：無 auth、專屬限流、欄位清洗、簽名彙總節流。
 */
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";

import { logger } from "../../utils/logger";
import cspReportRoutes, {
  resetCspReportAggregationForTest,
  shouldLogCspReport,
} from "../csp-report.routes";

const app = express();
app.use(cookieParser());
app.use("/api/csp-report", cspReportRoutes);
// 全域 error handler 替身：413/壞 JSON 在正式 app 走全域 handler
app.use(
  (
    err: { status?: number; type?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    res.status(err.status ?? 500).json({ error: err.type ?? "error", code: "TEST" });
  }
);

function report(overrides: Record<string, unknown> = {}) {
  return {
    "csp-report": {
      "document-uri": "https://example.com/dashboard/viewer/12345678?token=secret",
      "blocked-uri": "https://evil.example.com/x.js?y=1",
      "effective-directive": "script-src-elem",
      disposition: "report",
      "status-code": 200,
      ...overrides,
    },
  };
}

describe("POST /api/csp-report", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    resetCspReportAggregationForTest();
    warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("accepts application/csp-report with 204 and logs sanitized fields", async () => {
    const res = await request(app)
      .post("/api/csp-report")
      .set("Content-Type", "application/csp-report")
      .send(JSON.stringify(report()));

    expect(res.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledWith(
      "CSP_REPORT",
      expect.any(String),
      expect.objectContaining({
        directive: "script-src-elem",
        // blocked-uri 只留 origin、document 只留正規化 pathname（去 query）
        blockedUri: "https://evil.example.com",
        documentPath: "/dashboard/viewer/:id",
        signatureCount: 1,
      })
    );
  });

  it("keeps blocked-uri keywords (inline/eval) instead of origin-parsing them", async () => {
    const res = await request(app)
      .post("/api/csp-report")
      .send(report({ "blocked-uri": "inline", "effective-directive": "script-src" }));

    expect(res.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledWith(
      "CSP_REPORT",
      expect.any(String),
      expect.objectContaining({ blockedUri: "inline" })
    );
  });

  it("throttles repeated signatures: only first of a burst logs", async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app).post("/api/csp-report").send(report());
      expect(res.status).toBe(204);
    }
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong shape with 400 and wrong content-type with 415", async () => {
    const bad = await request(app).post("/api/csp-report").send({ nope: true });
    expect(bad.status).toBe(400);

    const wrongType = await request(app)
      .post("/api/csp-report")
      .set("Content-Type", "text/plain")
      .send("hello");
    expect(wrongType.status).toBe(415);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("rejects oversized payloads with 413 instead of truncating", async () => {
    const res = await request(app)
      .post("/api/csp-report")
      .send(report({ "blocked-uri": `https://evil.example.com/${"a".repeat(20_000)}` }));
    expect(res.status).toBe(413);
  });
});

describe("CSP 簽名彙總 LRU", () => {
  beforeEach(() => {
    resetCspReportAggregationForTest();
  });

  it("表滿 200 後新簽名仍記錄（淘汰最舊），被淘汰者回來 count 重算", () => {
    // 每分鐘 log 上限 30，推進 now 跨窗避免首次記錄被壓掉
    for (let i = 0; i < 200; i += 1) {
      const now = 60_000 * Math.floor(i / 30) + 1_000;
      expect(shouldLogCspReport(`sig-${i}`, now).log).toBe(true);
    }
    const later = 60_000 * 10;
    // 第 201 種：淘汰最舊的 sig-0，本身首次必記
    expect(shouldLogCspReport("sig-new", later)).toEqual(
      expect.objectContaining({ log: true, count: 1 })
    );
    // sig-0 已被淘汰，回來視為首次
    expect(shouldLogCspReport("sig-0", later)).toEqual(
      expect.objectContaining({ log: true, count: 1 })
    );
    // 近期命中的 sig-new 不被淘汰，count 續累且不重複 log
    expect(shouldLogCspReport("sig-new", later)).toEqual(
      expect.objectContaining({ log: false, count: 2 })
    );
  });

  it("首次撞上每分鐘上限時不消耗資格，下一筆補記且換窗回報 suppressed", () => {
    for (let i = 0; i < 30; i += 1) {
      expect(shouldLogCspReport(`burst-${i}`, 1_000).log).toBe(true);
    }
    // 第 31 種首次到期但額度已滿：壓掉並計 suppressed
    expect(shouldLogCspReport("burst-late", 1_000).log).toBe(false);
    expect(shouldLogCspReport("burst-late", 1_000).log).toBe(false);
    // 下一窗同簽名補記（count 已累計），且回報上一窗被壓掉的筆數
    const next = shouldLogCspReport("burst-late", 61_000);
    expect(next.log).toBe(true);
    expect(next.count).toBe(3);
    expect(next.suppressed).toBe(2);
  });
});
