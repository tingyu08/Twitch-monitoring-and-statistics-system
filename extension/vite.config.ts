import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { crx } from "@crxjs/vite-plugin";
import { createManifest } from "./manifest.config";

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  // 第 1 輪審查 #7：後端位址只在這裡解析一次，傳給 manifest builder；
  // 程序碼的 import.meta.env.VITE_API_BASE_URL 讀同一個 .env，
  // host_permissions 與 fetch 目標不會不一致。
  // loadEnv 目錄用設定檔所在目錄（import.meta.dirname），不要用 process.cwd()——
  // 從 monorepo 根目錄用 --config 執行時 cwd 會讀錯 .env。
  const env = loadEnv(mode, import.meta.dirname, "VITE_");
  let apiBaseUrl = env.VITE_API_BASE_URL?.trim();
  if (!apiBaseUrl) {
    if (command === "build") {
      // 建置沒設就直接失敗：靜默 fallback 會讓心跳無聲地打到錯的 host。
      // 判斷用 command === "build"，不要用 mode === "production"，
      // 否則 vite build --mode staging 會跳過檢查。
      throw new Error(
        "VITE_API_BASE_URL is required to build the extension (e.g. https://mao-twitch-analytics.zeabur.app)"
      );
    }
    // serve（本機開發）預設本機後端。
    apiBaseUrl = "http://localhost:4000";
  }

  const url = new URL(apiBaseUrl);
  // 第 2 輪審查 L5：https + 無 path 的要求套用到所有非開發 mode（不只
  // production——vite build --mode staging 以前會跳過檢查）。只有 development
  // 信任 localhost 與 http 後端；vite build --mode development 產出的就是
  // 信任 localhost/http 的開發版建置，這是刻意的。
  if (mode !== "development") {
    if (url.protocol !== "https:") {
      throw new Error(
        `VITE_API_BASE_URL must use https in non-development builds, got: ${apiBaseUrl}`
      );
    }
    if (url.pathname !== "/") {
      throw new Error(
        `VITE_API_BASE_URL must not contain a path in non-development builds, got: ${apiBaseUrl}`
      );
    }
  }

  return {
    // 第 2 輪審查 L5：把正規化過的 origin 注入程式碼，background 與 manifest
    // 用同一個值。以前 background 直接讀 import.meta.env.VITE_API_BASE_URL：
    // 設成 https://x.app/ 時能通過上面的檢查，但組 URL 會變成
    // https://x.app//api/...（雙斜線）；fallback 也一併刪掉。
    define: {
      __API_ORIGIN__: JSON.stringify(url.origin),
    },
    plugins: [react(), crx({ manifest: createManifest(url.origin, mode === "development") })],
  };
});
