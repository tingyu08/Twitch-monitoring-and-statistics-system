/**
 * 第 6 輪審查 WY：正式映像 smoke test（ci.yml docker-build job）。
 *
 * backend job 裝了 devDependencies，執行期套件誤放 devDependencies 在那裡
 * 一定全綠，只有 Dockerfile prune 後的映像會炸；VPS 換版前也只載入
 * db/prisma 與 migration-guard，app 載入失敗要等換上新容器才發現。
 * 這支在映像內以假 env 載入主要模組，驗 COPY 完整性與 prune 後的
 * 相依是否齊全。--network none 保證連不到任何 DB；不 require
 * dist/server.js（一載入就 listen），只檢查存在。
 *
 * 用法（WORKDIR /src，stdin 餵入，不進映像）：
 *   docker run --rm -i --network none -e ... twitch-ci node - < image_smoke.cjs
 * 需要的 env（NODE_ENV=production 由映像提供）：DATABASE_URL、FRONTEND_URL、
 * TWITCH_CLIENT_ID、TWITCH_CLIENT_SECRET、APP_JWT_SECRET、
 * VIEWER_TOKEN_ENCRYPTION_KEY（32 bytes base64）。
 */
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  const dist = path.join(process.cwd(), "backend", "dist");
  for (const file of ["server.js", "app.js"]) {
    if (!fs.existsSync(path.join(dist, file))) {
      throw new Error(`backend/dist/${file} 不存在（COPY 或 build 不完整）`);
    }
  }

  // ESM-only 相依走 new Function 動態 import，tsc 與 build 都看不到缺漏；
  // prune 誤刪時只有真的 import 才會炸。
  const esm = require(path.join(dist, "utils", "esm-import.js"));
  await Promise.all([
    esm.importTwurpleApi(),
    esm.importTwurpleAuth(),
    esm.importTwurpleChat(),
    esm.importTwurpleEventSub(),
    esm.importPLimit(),
  ]);

  // migration 檔案必須跟著映像走（COPY backend 含 prisma/migrations）
  const { listLocalMigrations } = require(path.join(dist, "utils", "migration-guard.js"));
  if (listLocalMigrations().length === 0) {
    throw new Error("listLocalMigrations() 為空（prisma/migrations 未進映像）");
  }

  // 靜態 require 鏈：prune 誤刪執行期相依會在這裡炸
  require(path.join(dist, "app.js"));
  require(path.join(dist, "jobs", "index.js"));
  require(path.join(dist, "workers.js"));
  require(path.join(dist, "services", "websocket.gateway.js"));

  console.log("image smoke ok");
}

main().then(
  // 部分模組 import 時會起計時器，明確 exit 避免掛住
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
