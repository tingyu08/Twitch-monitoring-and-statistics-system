import { defineManifest } from "@crxjs/vite-plugin";

// 第 1 輪審查 #7：manifest 改由程式產生，host_permissions 從同一個
// VITE_API_BASE_URL 帶入（與 background fetch 目標同一來源，不會不一致）。
// vite.config.ts 只解析一次 URL 後傳進來；不要在這裡讀 import.meta.env，
// 這個檔案是在 Node 端執行的。
export function createManifest(apiBaseUrl: string, isDevelopment = false) {
  const backendOrigin = new URL(apiBaseUrl).origin;
  // 第 6 輪審查 DT：只信任 README 列出的正式 dashboard 網域（另加開發用 localhost）；
  // 移除非本專案確認歸屬的 twitch-monitoring-and-statistics-system.vercel.app。
  const dashboardMatches = ["https://twitch-monitoring-and-statistics-sy.vercel.app/*"];
  // 第 1 輪審查次要項目 + 第 2 輪審查 L5：production build 不信任 localhost。
  // localhost:3000 只在開發模式的 matches 裡（本機 dashboard 需要 content
  // script 同步 token）；staging 等非開發 mode 也不信任。
  if (isDevelopment) {
    dashboardMatches.unshift("http://localhost:3000/*");
  }
  return defineManifest({
    manifest_version: 3,
    // 第 6 輪審查 LE：AbortSignal.timeout 需要 Chrome 103+，舊版呼叫會
    // 拋 TypeError 被判 transient、心跳永遠送不出去。
    minimum_chrome_version: "103",
    // 第 6 輪審查 AEI（rescore-2 #8）：名稱與版本以本檔為單一來源。
    // popup footer 以 chrome.runtime.getManifest() 讀版本、index.html
    // title 由 manifest.test 守衛對齊名稱；package.json 刻意不寫 version
    // （第二來源會漂移，且該檔在 CI 後端變更偵測路徑內，改版號會觸發
    // 後端重新部署）。改版只動這一行。
    name: "Twitch Watch Tracker",
    version: "1.0.0",
    description: "精準追蹤 Twitch 觀看時數並同步至 Bmad 儀表板",
    action: {
      default_popup: "index.html",
    },
    // 第 6 輪審查 DA：scripting 供 onInstalled 重新注入已開分頁的 content script
    // 注入/查分頁需要該頁的 host 權限（第 6 輪審查 DH：dashboard 已明列於 host_permissions）。
    permissions: ["storage", "alarms", "scripting"],
    // 後端 origin 必須在 host_permissions，MV3 service worker 才能繞過 CORS
    // 打後端（後端 CORS allowlist 沒有 chrome-extension:// origin）。
    // Chrome match pattern 一定要有 path（https://host/*），且不帶 port。
    // 第 6 輪審查 DH：dashboard origins 也明列（與 content_scripts.matches 同一份），
    // 不依賴 matches 隱含授權，確保 onInstalled 能 tabs.query / executeScript 重新注入
    // 已開的 dashboard 分頁；否則舊分頁的登出/同步 token 會無聲遺失。
    // 第 6 輪審查 VR（SEC-8）：只注入 www 頻道頁（心跳偵測的唯一
    // 目標），不再涵蓋登入頁等其他 *.twitch.tv 子網域。
    host_permissions: ["https://www.twitch.tv/*", ...dashboardMatches, `${backendOrigin}/*`],
    background: {
      service_worker: "src/background/index.ts",
      type: "module",
    },
    content_scripts: [
      {
        matches: ["https://www.twitch.tv/*", ...dashboardMatches],
        js: ["src/content/index.ts"],
        run_at: "document_end",
      },
    ],
  });
}
