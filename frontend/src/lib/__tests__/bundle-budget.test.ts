/**
 * Bundle 預算防線的邏輯測試。
 * 腳本本體在 frontend/scripts/check-bundle-budget.js（CommonJS，比照
 * csp.js 前例由 jest require），接線後在 next build 後執行。
 * 逐路由改讀 Turbopack 的 diagnostics/route-bundle-stats.json，
 * 推導不到路由/覆蓋不足/manifest 缺失一律失敗，不再 warning 跳過。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type ChunkSize = { gzipKb: number; rawBytes: number };
type RouteStat = {
  route: string;
  firstLoadUncompressedJsBytes: number;
  firstLoadChunkPaths: string[];
};
type Measured = {
  totalChunksKb: number;
  rootMainKb: number | null;
  routes: Array<{ route: string; firstLoadKb: number }>;
  missingRoutes: string[];
  firstLoadCssKb?: number;
  fontCssInFirstLoad?: string[];
};

const { deriveRoutesFromStats, evaluateBundle, measureBundle } =
  require("../../../scripts/check-bundle-budget.js") as {
    deriveRoutesFromStats: (
      stats: RouteStat[],
      chunkSizes: Map<string, ChunkSize>
    ) => Array<{ route: string; firstLoadKb: number }>;
    evaluateBundle: (
      measured: Measured,
      budgets?: {
        totalChunksKb: number;
        rootMainKb: number;
        defaultRouteFirstLoadKb: number;
        firstLoadCssKb?: number;
        routeFirstLoadKb: Record<string, number>;
      }
    ) => string[];
    measureBundle: (nextDir: string) => Measured;
  };

const BUDGETS = {
  totalChunksKb: 675,
  rootMainKb: 136,
  defaultRouteFirstLoadKb: 212,
  firstLoadCssKb: 24,
  routeFirstLoadKb: {
    "/[locale]/dashboard/streamer": 216,
    "/[locale]/dashboard/viewer/[channelId]": 216,
  },
};

describe("evaluateBundle (VY PERF-4 / ADW)", () => {
  it("passes when all metrics are within budget", () => {
    expect(
      evaluateBundle(
        {
          totalChunksKb: 636.7,
          rootMainKb: 130.3,
          routes: [{ route: "/[locale]/dashboard/viewer", firstLoadKb: 208.1 }],
          missingRoutes: [],
        },
        BUDGETS
      )
    ).toEqual([]);
  });

  it("treats exactly-at-budget as passing", () => {
    expect(
      evaluateBundle(
        {
          totalChunksKb: 675,
          rootMainKb: 136,
          routes: [{ route: "/[locale]", firstLoadKb: 212 }],
          missingRoutes: [],
        },
        BUDGETS
      )
    ).toEqual([]);
  });

  it("flags total, rootMain, and per-route overruns", () => {
    const violations = evaluateBundle(
      {
        totalChunksKb: 800,
        rootMainKb: 200,
        routes: [
          { route: "/[locale]/dashboard/streamer", firstLoadKb: 231 },
          { route: "/[locale]/privacy-policy", firstLoadKb: 221 },
        ],
        missingRoutes: [],
      },
      BUDGETS
    );
    expect(violations).toHaveLength(4);
    expect(violations.join("\n")).toContain("/[locale]/dashboard/streamer");
  });

  // 舊版 manifest 缺失/零路由只 warning 跳過（CI Turbopack 假綠），
  // 現在必須是 violation。
  it("flags first-load CSS overrun and font CSS in first load", () => {
    const violations = evaluateBundle(
      {
        totalChunksKb: 100,
        rootMainKb: 100,
        routes: [{ route: "/[locale]", firstLoadKb: 100 }],
        missingRoutes: [],
        firstLoadCssKb: 57,
        fontCssInFirstLoad: ["font.css"],
      },
      BUDGETS
    );
    expect(violations.join("\n")).toContain("首載 CSS");
    expect(violations.join("\n")).toContain("font.css");
  });

  it("fails when rootMain data is missing instead of skipping", () => {
    const violations = evaluateBundle(
      {
        totalChunksKb: 100,
        rootMainKb: null,
        routes: [{ route: "/[locale]", firstLoadKb: 100 }],
        missingRoutes: [],
      },
      BUDGETS
    );
    expect(violations.join("\n")).toContain("rootMain");
  });

  it("fails when no routes were derived instead of passing silently", () => {
    const violations = evaluateBundle(
      { totalChunksKb: 100, rootMainKb: 100, routes: [], missingRoutes: [] },
      BUDGETS
    );
    expect(violations.join("\n")).toContain("零路由");
  });

  it("fails when a page route is not covered by the stats", () => {
    const violations = evaluateBundle(
      {
        totalChunksKb: 100,
        rootMainKb: 100,
        routes: [{ route: "/[locale]", firstLoadKb: 100 }],
        missingRoutes: ["/[locale]/privacy-policy"],
      },
      BUDGETS
    );
    expect(violations.join("\n")).toContain("/[locale]/privacy-policy");
  });
});

describe("deriveRoutesFromStats (ADW)", () => {
  const chunkSizes = new Map<string, ChunkSize>([
    ["static/chunks/root.js", { gzipKb: 130, rawBytes: 400_000 }],
    ["static/chunks/page.js", { gzipKb: 60, rawBytes: 180_000 }],
  ]);

  it("sums gzip sizes of the route first-load chunks", () => {
    const routes = deriveRoutesFromStats(
      [
        {
          route: "/[locale]",
          firstLoadUncompressedJsBytes: 580_000,
          firstLoadChunkPaths: [".next/static/chunks/root.js", ".next/static/chunks/page.js"],
        },
      ],
      chunkSizes
    );
    expect(routes).toEqual([{ route: "/[locale]", firstLoadKb: 190 }]);
  });

  it("throws when a listed chunk is missing from the build output", () => {
    expect(() =>
      deriveRoutesFromStats(
        [
          {
            route: "/[locale]",
            firstLoadUncompressedJsBytes: 1,
            firstLoadChunkPaths: [".next/static/chunks/gone.js"],
          },
        ],
        chunkSizes
      )
    ).toThrow("不存在");
  });

  it("throws when raw sizes do not add up (stale stats from an old build)", () => {
    expect(() =>
      deriveRoutesFromStats(
        [
          {
            route: "/[locale]",
            firstLoadUncompressedJsBytes: 999,
            firstLoadChunkPaths: [".next/static/chunks/root.js"],
          },
        ],
        chunkSizes
      )
    ).toThrow("不符");
  });

  it("throws on empty stats instead of deriving zero routes", () => {
    expect(() => deriveRoutesFromStats([], chunkSizes)).toThrow("無路由資料");
  });
});

describe("measureBundle with a fake .next directory (ADW)", () => {
  function writeFakeNextDir(options: { withStats?: boolean; statsRoutes?: string[] } = {}) {
    const nextDir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-budget-"));
    fs.mkdirSync(path.join(nextDir, "static", "chunks"), { recursive: true });
    fs.mkdirSync(path.join(nextDir, "diagnostics"), { recursive: true });
    const rootJs = "x".repeat(1000);
    const pageJs = "y".repeat(500);
    fs.writeFileSync(path.join(nextDir, "static", "chunks", "root.js"), rootJs);
    fs.writeFileSync(path.join(nextDir, "static", "chunks", "main.css"), "body{}".repeat(100));
    fs.writeFileSync(
      path.join(nextDir, "static", "chunks", "font.css"),
      "@font-face{font-family:x}".repeat(60)
    );
    fs.mkdirSync(path.join(nextDir, "server", "app", "[locale]"), { recursive: true });
    fs.writeFileSync(
      path.join(nextDir, "server", "app", "[locale]", "page_client-reference-manifest.js"),
      'const s=["static/chunks/main.css"];'
    );
    fs.writeFileSync(path.join(nextDir, "static", "chunks", "page.js"), pageJs);
    fs.writeFileSync(
      path.join(nextDir, "build-manifest.json"),
      JSON.stringify({ rootMainFiles: ["static/chunks/root.js"] })
    );
    fs.writeFileSync(
      path.join(nextDir, "app-path-routes-manifest.json"),
      JSON.stringify({
        "/[locale]/page": "/[locale]",
        "/[locale]/privacy-policy/page": "/[locale]/privacy-policy",
        "/_global-error/page": "/_global-error",
        "/api/auth/login/route": "/api/auth/login",
      })
    );
    if (options.withStats !== false) {
      const routes = options.statsRoutes ?? ["/[locale]", "/[locale]/privacy-policy"];
      fs.writeFileSync(
        path.join(nextDir, "diagnostics", "route-bundle-stats.json"),
        JSON.stringify(
          routes.map((route) => ({
            route,
            firstLoadUncompressedJsBytes: rootJs.length + pageJs.length,
            firstLoadChunkPaths: [".next/static/chunks/root.js", ".next/static/chunks/page.js"],
          }))
        )
      );
    }
    return nextDir;
  }

  it("measures routes and coverage from a Turbopack-shaped build", () => {
    const measured = measureBundle(writeFakeNextDir());
    expect(measured.routes.map(({ route }) => route).sort()).toEqual([
      "/[locale]",
      "/[locale]/privacy-policy",
    ]);
    // /_global-error 不在 stats 內屬預期，route handler 不算 page 路由
    expect(measured.missingRoutes).toEqual([]);
    expect(measured.rootMainKb).not.toBeNull();
    // 首載 CSS 只算 manifest 引用的 main.css，字型 CSS 未進首載
    expect(measured.firstLoadCssKb).toBeGreaterThan(0);
    expect(measured.fontCssInFirstLoad).toEqual([]);
  });

  it("reports page routes missing from the stats as uncovered", () => {
    const measured = measureBundle(writeFakeNextDir({ statsRoutes: ["/[locale]"] }));
    expect(measured.missingRoutes).toEqual(["/[locale]/privacy-policy"]);
  });

  it("throws when route-bundle-stats.json is missing (non-Turbopack build)", () => {
    expect(() => measureBundle(writeFakeNextDir({ withStats: false }))).toThrow(
      "route-bundle-stats.json"
    );
  });
});
