/**
 * Bundle 預算防線。
 *
 * N+1 與索引有後端 pg 測試守，bundle 膨脹原先沒有任何自動防線：
 * 新的大型相依、或 dynamic() 懶載入退化成直接載入，都要等使用者
 * 感覺變慢才發現。本腳本在 next build 後量測四個指標（gzip KB）：
 *   1. static/chunks 全部 JS 總量（抓新的大型相依）
 *   2. build-manifest rootMainFiles（每頁共用的 first-load 底盤）
 *   3. 逐路由 first-load（抓懶載入退化）
 *   4. 首載 CSS 檔聯集（抓字型 @font-face 切片膨脹）
 * 超標 exit 1。
 *
 * 舊版逐路由靠 webpack 檔名（app 下 page-*.js）
 * 推導，CI 的 Turbopack build chunk 為扁平 hash 檔名，推導零路由只
 * 印 warning 仍通過（假綠），且舊推導漏算 page 依賴的 shared vendor
 * chunks。改讀 Turbopack 產出的 diagnostics/route-bundle-stats.json
 * （逐路由 firstLoadChunkPaths，未文件化但由 Turbopack 原生寫出；
 * 與預渲染 HTML 的 script 標籤核對一致）。防假綠規則：
 *   - stats 檔缺失（非 Turbopack build 或 Next 改版）→ 直接失敗，
 *     不退回其他推導；
 *   - stats 列的 chunk 在磁碟上不存在、或原始大小加總與
 *     firstLoadUncompressedJsBytes 不符（舊 stats 殘留）→ 失敗；
 *   - stats 路由集合未覆蓋 app-path-routes-manifest.json 的全部
 *     page 路由（僅排除 /_global-error，它不在 stats 內）→ 失敗；
 *   - build-manifest 無 rootMainFiles 或其 chunk 缺失 → 失敗。
 * 預算以 Turbopack 實測校準（量測定義已變更，舊 webpack 推導
 * 最高 150.6KB、default 預算 175KB 不再適用），之後只降不升；
 * 紅燈先看量測值找重複模組/可刪的 chunk，不要直接調高數字
 * 求綠。注意總量含懶載入 chunk，改懶載入只降 first-load、
 * 不降總量（socket chunk 移到 lazy 即如此）。
 * 最近實測（Turbopack chunking minChunkSize 由預設 20000
 * 降至 12000 後，見 next.config.mjs 註解）：total 643.5
 * （調整前 683.9，小於門檻的共用模組被複製進多個 chunk；
 * 總量預算隨實測由 675 收緊至 655）/ rootMain 130.6 /
 * 首載 CSS 19.1（字型 CSS 103KB raw 已移出首載）/
 * viewer/[channelId] 214.3、streamer 214.2、viewer 209.7
 * （chunk 數增加使 dashboard first-load 各增約 3，仍在
 * 預算內）；各預算隨實測收緊，socket 或字型退回首載會被擋。
 *
 * 用法：node scripts/check-bundle-budget.js [nextDir]
 * 接線（frontend job Build step 之後）：
 *   - name: Bundle budget
 *     working-directory: frontend
 *     run: node scripts/check-bundle-budget.js
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const BUDGETS = {
  totalChunksKb: 655,
  rootMainKb: 136,
  defaultRouteFirstLoadKb: 212,
  // 首載 CSS（各路由 entryCSSFiles 聯集 gzip）：中文字型
  // @font-face 切片宣告約 103KB raw/gzip 37KB 已改延後載入，
  // 不可再進首載；預算只降不升，量測後校準。
  firstLoadCssKb: 24,
  routeFirstLoadKb: {
    "/[locale]/dashboard/streamer": 216,
    "/[locale]/dashboard/viewer/[channelId]": 216,
  },
};

// stats 不含此特殊頁（實測核對），覆蓋率檢查排除之；其餘 page 路由
// 必須全數出現在 stats，否則視為推導失效。
const STATS_EXCLUDED_ROUTES = new Set(["/_global-error"]);

function gzipKb(buffer) {
  return zlib.gzipSync(buffer, { level: 9 }).length / 1024;
}

/** 遞迴收集 static/chunks 下所有 .js（key 為相對 .next 路徑，含 gzip 與原始大小） */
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
        const buffer = fs.readFileSync(full);
        sizes.set(rel, { gzipKb: gzipKb(buffer), rawBytes: buffer.length });
      }
    }
  };
  walk(chunksDir);
  return sizes;
}

function readJson(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`找不到 ${label}：${filePath}（需 Turbopack 的 next build 產物）`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/** stats 的 chunk 路徑形如 ".next/static/chunks/x.js"，正規化為相對 .next 路徑 */
function normalizeChunkPath(chunkPath) {
  return chunkPath.replace(/^\.next\//, "");
}

/**
 * 從 route-bundle-stats 推導逐路由 first-load（gzip KB）。
 * chunk 缺失或原始大小加總不符（舊 stats 殘留）直接 throw，不以 0 計。
 */
function deriveRoutesFromStats(stats, chunkSizes) {
  if (!Array.isArray(stats) || stats.length === 0) {
    throw new Error("route-bundle-stats.json 無路由資料，逐路由檢查無法進行");
  }
  const routes = stats.map((entry) => {
    let firstLoadKb = 0;
    let rawBytes = 0;
    for (const chunkPath of entry.firstLoadChunkPaths ?? []) {
      const rel = normalizeChunkPath(chunkPath);
      const size = chunkSizes.get(rel);
      if (!size) {
        throw new Error(
          `路由 ${entry.route} 的 chunk 不存在於 build 產物：${rel}` +
            "（stats 可能為舊 build 殘留，需 Turbopack 重新 build）"
        );
      }
      firstLoadKb += size.gzipKb;
      rawBytes += size.rawBytes;
    }
    if (rawBytes !== entry.firstLoadUncompressedJsBytes) {
      throw new Error(
        `路由 ${entry.route} 的 chunk 原始大小加總 ${rawBytes} 與 stats 的 ` +
          `${entry.firstLoadUncompressedJsBytes} 不符（stats 可能為舊 build 殘留）`
      );
    }
    return { route: entry.route, firstLoadKb };
  });
  return routes.sort((a, b) => b.firstLoadKb - a.firstLoadKb);
}

/** app-path-routes-manifest 中全部 page 路由（排除 stats 不含的特殊頁） */
function expectedPageRoutes(nextDir) {
  const manifest = readJson(
    path.join(nextDir, "app-path-routes-manifest.json"),
    "app-path-routes-manifest.json"
  );
  const routes = new Set();
  for (const [appPath, route] of Object.entries(manifest)) {
    if (appPath.endsWith("/page") && !STATS_EXCLUDED_ROUTES.has(route)) {
      routes.add(route);
    }
  }
  return routes;
}

/** 純函式：量測值對照預算，回傳超標/失效清單（空陣列 = 通過；等於上限算通過） */
function evaluateBundle(measured, budgets = BUDGETS) {
  const violations = [];
  if (measured.totalChunksKb > budgets.totalChunksKb) {
    violations.push(
      `chunks 總量 ${measured.totalChunksKb.toFixed(1)}KB > 預算 ${budgets.totalChunksKb}KB`
    );
  }
  if (measured.rootMainKb === null) {
    violations.push("build-manifest.json 無 rootMainFiles，rootMain 檢查無法進行");
  } else if (measured.rootMainKb > budgets.rootMainKb) {
    violations.push(`rootMain ${measured.rootMainKb.toFixed(1)}KB > 預算 ${budgets.rootMainKb}KB`);
  }
  if (measured.routes.length === 0) {
    violations.push("逐路由推導為零路由，逐路由檢查無法進行");
  }
  for (const route of measured.missingRoutes ?? []) {
    violations.push(`路由 ${route} 未出現在 route-bundle-stats，逐路由檢查未覆蓋`);
  }
  if (
    measured.firstLoadCssKb !== undefined &&
    budgets.firstLoadCssKb !== undefined &&
    measured.firstLoadCssKb > budgets.firstLoadCssKb
  ) {
    violations.push(
      `首載 CSS ${measured.firstLoadCssKb.toFixed(1)}KB > 預算 ${budgets.firstLoadCssKb}KB`
    );
  }
  for (const file of measured.fontCssInFirstLoad ?? []) {
    violations.push(`字型 CSS ${file} 進了首載（應延後載入，見 lib/noto-sans-tc-font.ts）`);
  }
  for (const { route, firstLoadKb } of measured.routes) {
    const budget = budgets.routeFirstLoadKb[route] ?? budgets.defaultRouteFirstLoadKb;
    if (firstLoadKb > budget) {
      violations.push(`路由 ${route} first-load ${firstLoadKb.toFixed(1)}KB > 預算 ${budget}KB`);
    }
  }
  return violations;
}

/**
 * 首載 CSS 量測：各路由 page_client-reference-manifest 引用的
 * CSS 檔聯集（gzip KB），以及其中含大量 @font-face 的字型
 * CSS 檔（中文字型切片宣告，延後載入後不應出現在首載）。
 * manifest 不存在（非 Turbopack build）回 0/空清單，JS 路由
 * 檢查已 fail-closed 把關 build 形狀。
 */
function measureFirstLoadCss(nextDir) {
  const chunksDir = path.join(nextDir, "static", "chunks");
  const cssFiles = new Map();
  const walkCss = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkCss(full);
      } else if (entry.name.endsWith(".css")) {
        const buffer = fs.readFileSync(full);
        const fontFaceCount = (buffer.toString("utf8").match(/@font-face/g) ?? []).length;
        cssFiles.set(entry.name, { gzipKb: gzipKb(buffer), fontFaceCount });
      }
    }
  };
  walkCss(chunksDir);

  const referenced = new Set();
  const appDir = path.join(nextDir, "server", "app");
  const walkManifests = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkManifests(full);
      } else if (entry.name.endsWith("page_client-reference-manifest.js")) {
        const text = fs.readFileSync(full, "utf8");
        for (const match of text.matchAll(/([A-Za-z0-9_-]+\.css)/g)) {
          referenced.add(match[1]);
        }
      }
    }
  };
  walkManifests(appDir);

  let firstLoadCssKb = 0;
  const fontCssInFirstLoad = [];
  for (const name of referenced) {
    const file = cssFiles.get(name);
    if (!file) continue;
    firstLoadCssKb += file.gzipKb;
    if (file.fontFaceCount >= 50) {
      fontCssInFirstLoad.push(name);
    }
  }
  return { firstLoadCssKb, fontCssInFirstLoad };
}

function measureBundle(nextDir) {
  const chunkSizes = collectChunkSizes(nextDir);
  const totalChunksKb = [...chunkSizes.values()].reduce((sum, size) => sum + size.gzipKb, 0);

  const manifest = readJson(path.join(nextDir, "build-manifest.json"), "build-manifest.json");
  let rootMainKb = null;
  if (Array.isArray(manifest.rootMainFiles) && manifest.rootMainFiles.length > 0) {
    rootMainKb = 0;
    for (const rel of manifest.rootMainFiles) {
      const size = chunkSizes.get(rel);
      if (!size) {
        throw new Error(`rootMainFiles 的 chunk 不存在於 build 產物：${rel}`);
      }
      rootMainKb += size.gzipKb;
    }
  }

  const stats = readJson(
    path.join(nextDir, "diagnostics", "route-bundle-stats.json"),
    "diagnostics/route-bundle-stats.json"
  );
  const routes = deriveRoutesFromStats(stats, chunkSizes);
  const covered = new Set(routes.map(({ route }) => route));
  const missingRoutes = [...expectedPageRoutes(nextDir)].filter((route) => !covered.has(route));

  const { firstLoadCssKb, fontCssInFirstLoad } = measureFirstLoadCss(nextDir);
  return { totalChunksKb, rootMainKb, routes, missingRoutes, firstLoadCssKb, fontCssInFirstLoad };
}

function main() {
  const nextDir = process.argv[2] ?? path.join(__dirname, "..", ".next");
  if (!fs.existsSync(path.join(nextDir, "static", "chunks"))) {
    console.error(`找不到 build 產物：${nextDir}/static/chunks（先跑 next build）`);
    process.exit(1);
  }
  let measured;
  try {
    measured = measureBundle(nextDir);
  } catch (error) {
    console.error(`::error::bundle 量測失敗：${error.message}`);
    process.exit(1);
  }
  console.log(
    `chunks 總量（gzip）：${measured.totalChunksKb.toFixed(1)}KB / ${BUDGETS.totalChunksKb}KB`
  );
  console.log(
    `首載 CSS（gzip）：${measured.firstLoadCssKb.toFixed(1)}KB / ${BUDGETS.firstLoadCssKb}KB`
  );
  if (measured.rootMainKb !== null) {
    console.log(`rootMain（gzip）：${measured.rootMainKb.toFixed(1)}KB / ${BUDGETS.rootMainKb}KB`);
  }
  for (const { route, firstLoadKb } of measured.routes) {
    const budget = BUDGETS.routeFirstLoadKb[route] ?? BUDGETS.defaultRouteFirstLoadKb;
    console.log(`  ${route} first-load ~${firstLoadKb.toFixed(1)}KB / ${budget}KB`);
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

module.exports = {
  BUDGETS,
  collectChunkSizes,
  deriveRoutesFromStats,
  evaluateBundle,
  measureBundle,
  measureFirstLoadCss,
};
