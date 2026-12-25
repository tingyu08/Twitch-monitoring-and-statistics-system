/**
 * Bundle 預算防線的邏輯測試（第 6 輪審查 VY / PERF-4）。
 * 腳本本體在 frontend/scripts/check-bundle-budget.js（CommonJS，比照
 * csp.js 前例由 jest require），CI 接線後在 next build 後執行。
 */

const { deriveRoutes, evaluateBundle } = require("../../../scripts/check-bundle-budget.js") as {
  deriveRoutes: (
    chunkSizes: Map<string, number>,
    rootMainKb: number | null
  ) => Array<{ route: string; firstLoadKb: number }>;
  evaluateBundle: (
    measured: {
      totalChunksKb: number;
      rootMainKb: number | null;
      routes: Array<{ route: string; firstLoadKb: number }>;
    },
    budgets?: {
      totalChunksKb: number;
      rootMainKb: number;
      defaultRouteFirstLoadKb: number;
      routeFirstLoadKb: Record<string, number>;
    }
  ) => string[];
};

const BUDGETS = {
  totalChunksKb: 800,
  rootMainKb: 160,
  defaultRouteFirstLoadKb: 175,
  routeFirstLoadKb: { "/[locale]/dashboard/streamer": 190 },
};

describe("evaluateBundle (VY PERF-4)", () => {
  it("passes when all metrics are within budget", () => {
    expect(
      evaluateBundle(
        {
          totalChunksKb: 692,
          rootMainKb: 132,
          routes: [{ route: "/[locale]/dashboard/viewer", firstLoadKb: 140 }],
        },
        BUDGETS
      )
    ).toEqual([]);
  });

  it("treats exactly-at-budget as passing", () => {
    expect(
      evaluateBundle(
        {
          totalChunksKb: 800,
          rootMainKb: 160,
          routes: [{ route: "/[locale]", firstLoadKb: 175 }],
        },
        BUDGETS
      )
    ).toEqual([]);
  });

  it("flags total, rootMain, and per-route overruns", () => {
    const violations = evaluateBundle(
      {
        totalChunksKb: 900,
        rootMainKb: 200,
        routes: [
          { route: "/[locale]/dashboard/streamer", firstLoadKb: 191 },
          { route: "/[locale]/privacy-policy", firstLoadKb: 176 },
        ],
      },
      BUDGETS
    );
    expect(violations).toHaveLength(4);
    expect(violations.join("\n")).toContain("/[locale]/dashboard/streamer");
  });

  it("skips rootMain check when manifest data is missing", () => {
    expect(evaluateBundle({ totalChunksKb: 100, rootMainKb: null, routes: [] }, BUDGETS)).toEqual(
      []
    );
  });
});

describe("deriveRoutes (VY PERF-4)", () => {
  it("sums rootMain, ancestor layouts, and page chunk per route", () => {
    const chunkSizes = new Map<string, number>([
      ["static/chunks/app/layout-root.js", 2],
      ["static/chunks/app/[locale]/layout-locale.js", 3],
      ["static/chunks/app/[locale]/dashboard/viewer/page-viewer.js", 6],
      ["static/chunks/app/page-home.js", 1],
      ["static/chunks/1308.chart.js", 117],
    ]);

    const routes = deriveRoutes(chunkSizes, 132);

    expect(routes).toEqual([
      { route: "/[locale]/dashboard/viewer", firstLoadKb: 132 + 2 + 3 + 6 },
      { route: "/", firstLoadKb: 132 + 2 + 1 },
    ]);
  });

  it("returns no routes when rootMain is unknown (manifest missing)", () => {
    const chunkSizes = new Map<string, number>([["static/chunks/app/page-home.js", 1]]);
    expect(deriveRoutes(chunkSizes, null)).toEqual([]);
  });
});
