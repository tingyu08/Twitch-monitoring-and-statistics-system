/**
 * Bundle 預算防線（第 6 輪審查 VY / PERF-4）。
 *
 * N+1 與索引有後端 pg 測試守，bundle 膨脹原先沒有任何自動防線：
 * 新的大型相依、或 dynamic() 懶載入退化成直接載入，都要等使用者
 * 感覺變慢才發現。本腳本在 next build 後量測三個指標（gzip KB）：
 *   1. static/chunks 全部 JS 總量（抓新的大型相依）
 *   2. build-manifest rootMainFiles（每頁共用的 first-load 底盤）
 *   3. 逐路由 first-load 近似值（rootMain + 路徑上 layout chunks +
 *      page chunk；抓懶載入退化）
 * 超標 exit 1。預算以 2026-12-25 本機 webpack build 實測 + 約 15%
 * 餘裕訂定（total 692 / rootMain 132 / 路由最高約 147），只降不升；
 * CI 的 Turbopack build chunk 切分不同，首次接線若量測值系統性偏移，
 * 先校準一次預算並註明，之後維持只降不升。
 *
 * 用法：node scripts/check-bundle-budget.js [nextDir]
 * CI 接線（frontend job Build step 之後）：
 *   - name: Bundle budget
 *     working-directory: frontend
 *     run: node scripts/check-bundle-budget.js
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const BUDGETS = {
  totalChunksKb: 800,
  rootMainKb: 160,
  defaultRouteFirstLoadKb: 175,
  routeFirstLoadKb: {
    "/[locale]/dashboard/streamer": 190,
  },
};

function gzipKb(buffer) {
  return zlib.gzipSync(buffer, { level: 9 }).length / 1024;
}

/** 遞迴收集 static/chunks 下所有 .js 的 gzip 大小（key 為相對 .next 路徑） */
function collectChunkSizes(nextDir) {
  const chunksDir = path.join(nextDir, "static", "chunks");
  const sizes = new Map();
  if (!fs.existsSync(chunksDir)) {
    return sizes;
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".js")) {
        const rel = path.relative(nextDir, full).split(path.sep).join("/");
        sizes.set(rel, gzipKb(fs.readFileSync(full)));
      }
    }
  };
  walk(chunksDir);
  return sizes;
}

/**
 * 從 chunk 大小表推導逐路由 first-load 近似值。
 * 路由 = static/chunks/app 下含 page-*.js 的目錄；layout chunks 沿
 * 目錄祖先鏈加總（app/layout-*.js、app/[locale]/layout-*.js …）。
 * rootMainKb 為 null（manifest 缺失）時回傳空陣列，呼叫端只查總量。
 */
function deriveRoutes(chunkSizes, rootMainKb) {
  if (rootMainKb === null) {
    return [];
  }
  const appPrefix = "static/chunks/app/";
  const layoutByDir = new Map();
  const pageByDir = new Map();
  for (const [rel, kb] of chunkSizes) {
    if (!rel.startsWith(appPrefix)) continue;
    const rest = rel.slice(appPrefix.length);
    const dir = path.posix.dirname(rest);
    const base = path.posix.basename(rest);
    if (/^layout-[^/]+\.js$/.test(base)) {
      layoutByDir.set(dir, (layoutByDir.get(dir) ?? 0) + kb);
    } else if (/^page-[^/]+\.js$/.test(base)) {
      pageByDir.set(dir, (pageByDir.get(dir) ?? 0) + kb);
    }
  }
  const routes = [];
  for (const [dir, pageKb] of pageByDir) {
    let layoutKb = 0;
    let cursor = dir;
    for (;;) {
      layoutKb += layoutByDir.get(cursor) ?? 0;
      if (cursor === ".") break;
      cursor = path.posix.dirname(cursor);
    }
    const route = dir === "." ? "/" : `/${dir}`;
    routes.push({ route, firstLoadKb: rootMainKb + layoutKb + pageKb });
  }
  return routes.sort((a, b) => b.firstLoadKb - a.firstLoadKb);
}

/** 純函式：量測值對照預算，回傳超標清單（空陣列 = 通過；等於上限算通過） */
function evaluateBundle(measured, budgets = BUDGETS) {
  const violations = [];
  if (measured.totalChunksKb > budgets.totalChunksKb) {
    violations.push(
      `chunks 總量 ${measured.totalChunksKb.toFixed(1)}KB > 預算 ${budgets.totalChunksKb}KB`
    );
  }
  if (measured.rootMainKb !== null && measured.rootMainKb > budgets.rootMainKb) {
    violations.push(`rootMain ${measured.rootMainKb.toFixed(1)}KB > 預算 ${budgets.rootMainKb}KB`);
  }
  for (const { route, firstLoadKb } of measured.routes) {
    const budget = budgets.routeFirstLoadKb[route] ?? budgets.defaultRouteFirstLoadKb;
    if (firstLoadKb > budget) {
      violations.push(`路由 ${route} first-load ${firstLoadKb.toFixed(1)}KB > 預算 ${budget}KB`);
    }
  }
  return violations;
}

function measureBundle(nextDir) {
  const chunkSizes = collectChunkSizes(nextDir);
  const totalChunksKb = [...chunkSizes.values()].reduce((sum, kb) => sum + kb, 0);

  let rootMainKb = null;
  const manifestPath = path.join(nextDir, "build-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (Array.isArray(manifest.rootMainFiles) && manifest.rootMainFiles.length > 0) {
      rootMainKb = manifest.rootMainFiles.reduce((sum, rel) => sum + (chunkSizes.get(rel) ?? 0), 0);
    }
  }

  return { totalChunksKb, rootMainKb, routes: deriveRoutes(chunkSizes, rootMainKb) };
}

function main() {
  const nextDir = process.argv[2] ?? path.join(__dirname, "..", ".next");
  if (!fs.existsSync(path.join(nextDir, "static", "chunks"))) {
    console.error(`找不到 build 產物：${nextDir}/static/chunks（先跑 next build）`);
    process.exit(1);
  }
  const measured = measureBundle(nextDir);
  console.log(
    `chunks 總量（gzip）：${measured.totalChunksKb.toFixed(1)}KB / ${BUDGETS.totalChunksKb}KB`
  );
  if (measured.rootMainKb === null) {
    console.log("::warning::build-manifest.json 無 rootMainFiles，跳過 rootMain/逐路由檢查");
  } else {
    console.log(`rootMain（gzip）：${measured.rootMainKb.toFixed(1)}KB / ${BUDGETS.rootMainKb}KB`);
    if (measured.routes.length === 0) {
      // 第 6 輪審查 WO：Turbopack chunk 命名與 webpack 不同，逐路由推導
      // 可能零路由而靜默通過；明示此時只有總量與 rootMain 生效。
      console.log(
        "::warning::逐路由推導為零路由（chunk 命名不符），本次只有總量與 rootMain 檢查生效"
      );
    }
    for (const { route, firstLoadKb } of measured.routes) {
      const budget = BUDGETS.routeFirstLoadKb[route] ?? BUDGETS.defaultRouteFirstLoadKb;
      console.log(`  ${route} first-load ~${firstLoadKb.toFixed(1)}KB / ${budget}KB`);
    }
  }
  const violations = evaluateBundle(measured);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`::error::bundle 超標：${violation}`);
    }
    process.exit(1);
  }
  console.log("bundle 預算通過");
}

if (require.main === module) {
  main();
}

module.exports = { BUDGETS, collectChunkSizes, deriveRoutes, evaluateBundle, measureBundle };
