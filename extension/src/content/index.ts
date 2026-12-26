/**
 * Bmad Extension - Content Script
 *
 * 職責：
 * 1. 接收網頁傳來的 Token (透過 postMessage)
 * 2. 偵測 Twitch 頻道與播放狀態
 * 3. 定時發送 Heartbeat 給 Background
 *
 * P0 Security: Fixed postMessage origin validation
 */

// 訊息型別只用 import type，執行期不引入共用 chunk，
// 避免改變 content script 注入格式。
import type {
  AuthSyncResponse,
  ContentPingMessage,
  ContentPingResponse,
  HeartbeatMessage,
  LogoutMessage,
  SyncTokenMessage,
} from "../messages";

// ============ 常數定義 ============
// L5：localhost 只在開發模式信任（與 manifest 一致）；staging 等
// 非開發 build 不信任 localhost dashboard。
const ALLOWED_ORIGINS = [
  ...(import.meta.env.MODE === "development" ? ["http://localhost:3000"] : []),
  // 只信任 README 列出的正式網域，移除 ...-system.vercel.app。
  "https://twitch-monitoring-and-statistics-sy.vercel.app",
];

const HEARTBEAT_INTERVAL_MS = 30 * 1000; // 30 秒

// 回應 background 的存活 ping（名稱須與 background
// CONTENT_PING_MESSAGE 一致），取代 EP 的 globalThis 標記。extension 更新/停用再
// 啟用後，舊 orphan 收不到新 runtime 的訊息，background 據此判定需要重新注入。
const CONTENT_PING_MESSAGE = "BMAD_CONTENT_PING" satisfies ContentPingMessage["type"];

// postMessage / runtime message 以 unknown 收下逐欄窄化。
function recordField(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object") {
    return (value as Record<string, unknown>)[key];
  }
  return undefined;
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (recordField(message, "type") !== CONTENT_PING_MESSAGE) return false;
  sendResponse({ alive: true } satisfies ContentPingResponse);
  return false;
});

// ============ Token Sync ============
// 次要項目：這個 content script 同時注入 dashboard 與 www.twitch.tv。
// 只在頁面本身就是白名單來源（dashboard）時才註冊 token listener；在
// Twitch 頁面不註冊，否則 Twitch 頁面上的任意 script 都能 postMessage 偽造
// BMAD_SYNC_TOKEN，background 只驗 JWT 格式，會被拿來劫持追蹤資料。
// handler 進一步要求 event.source === window 且
// event.origin === window.location.origin（只收同源訊息），不接受跨來源。
// extension 更新/重載後，這個分頁裡的舊 content script 會變成
// orphan（chrome.runtime 失效，sendMessage 同步 throw 或 callback 帶 lastError）。
// 以前 token 同步 / 登出會無聲遺失（登出後 background 仍持有 token、繼續上傳觀看）。
// 現在失敗時通知網頁 BMAD_EXTENSION_STALE，由前端提示使用者重新整理。
function notifyExtensionStale(): void {
  window.postMessage({ type: "BMAD_EXTENSION_STALE" }, window.location.origin);
}

function handleDashboardMessage(event: MessageEvent): void {
  // P0 Security: Validate origin strictly
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;

  const data: unknown = event.data;
  const dataType = recordField(data, "type");

  // background onInstalled 重新注入的新 content script 載入時會
  // 送 READY；舊 orphan 收到且自己的 runtime 已失效，代表已有新實例接手，
  // 移除自己的 listener，避免之後每次同步/登出都誤報 STALE。
  if (dataType === "BMAD_EXTENSION_READY") {
    if (!chrome.runtime?.id) {
      window.removeEventListener("message", handleDashboardMessage);
    }
    return;
  }

  const syncToken = recordField(data, "token");
  if (dataType === "BMAD_SYNC_TOKEN" && typeof syncToken === "string" && syncToken) {
    console.log("[Bmad] Received token from web app");

    // 轉發給 Background
    try {
      chrome.runtime.sendMessage(
        {
          type: "SYNC_TOKEN",
          token: syncToken,
        } satisfies SyncTokenMessage,
        (response?: AuthSyncResponse) => {
          // 送達失敗（無接收端）不能回報成功
          if (chrome.runtime?.lastError) {
            notifyExtensionStale();
            return;
          }
          // 背景明確回 success:false（拒收）不能回報成功；
          // 與 runtime 失效分開通知，前端走重試而非提示重新整理
          if (response?.success !== true) {
            window.postMessage({ type: "BMAD_SYNC_FAILED" }, event.origin);
            return;
          }
          // P0 Security: Use specific origin instead of "*"
          window.postMessage({ type: "BMAD_SYNC_SUCCESS" }, event.origin);
        }
      );
    } catch (error) {
      console.warn("[Bmad] Failed to forward token; extension context invalidated", error);
      notifyExtensionStale();
    }
  }

  // M2：dashboard 登出時通知 background 清掉 token 與待上傳
  // session，避免登出後錄的觀看紀錄上傳給下一個登入者。放在同一個白名單
  // listener 內：Twitch 頁面不註冊這個 listener，收不到也轉發不了 BMAD_LOGOUT。
  if (dataType === "BMAD_PING") {
    // orphan 不再回 READY（會讓自己移除 listener、也誤報已連線）
    if (!chrome.runtime?.id) {
      notifyExtensionStale();
      return;
    }
    window.postMessage({ type: "BMAD_EXTENSION_READY" }, window.location.origin);
  }

  if (dataType === "BMAD_LOGOUT") {
    console.log("[Bmad] Received logout from web app");
    try {
      // 不帶 callback 時 MV3 回傳 Promise：rejection（無接收端）同樣視為失效。
      const pending: unknown = chrome.runtime.sendMessage({
        type: "LOGOUT",
      } satisfies LogoutMessage);
      if (pending instanceof Promise) pending.catch(() => notifyExtensionStale());
    } catch (error) {
      console.warn("[Bmad] Failed to forward logout; extension context invalidated", error);
      notifyExtensionStale();
    }
  }
}

if (ALLOWED_ORIGINS.includes(window.location.origin)) {
  window.addEventListener("message", handleDashboardMessage);
}

// ============ Twitch 偵測 ============
function getTwitchChannel(): string | null {
  // URL 格式: https://www.twitch.tv/channelName
  const match = window.location.pathname.match(/^\/([a-zA-Z0-9_]+)$/);
  if (match) {
    const channelName = (match[1] ?? "").toLowerCase();
    // 排除非頻道頁面
    const excludedPaths = [
      "directory",
      "settings",
      "inventory",
      "drops",
      "wallet",
      "subscriptions",
    ];
    if (!excludedPaths.includes(channelName)) {
      return channelName;
    }
  }
  return null;
}

function isVideoPlaying(): boolean {
  const video = document.querySelector("video");
  if (!video) return false;
  return !video.paused && !video.ended && video.readyState > 2;
}

// ============ Heartbeat 發送 ============
let lastChannel: string | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/**
 * extension 更新/重載後，舊 content script 的 runtime 失效
 * （chrome.runtime.id 變 undefined，sendMessage 同步 throw "Extension context
 * invalidated"）。偵測到就停掉自己的計時器，交給 background onInstalled 重新
 * 注入的新 content script 接手，不再每 30 秒丟未捕捉錯誤。
 */
function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function sendHeartbeat() {
  // 只在 Twitch 網域執行
  if (!window.location.hostname.includes("twitch.tv")) return;

  if (!chrome.runtime?.id) {
    stopHeartbeat();
    return;
  }

  const channel = getTwitchChannel();
  const isPlaying = isVideoPlaying();
  // epic-10 規格「只追蹤前台標籤」（isPageVisible），
  // 原實作沒判斷，背景分頁與同視窗多分頁同時播放都會被計入，開 N 個
  // 分頁時數約放大 N 倍。heartbeat 停送即停計，不需收尾訊息；切到背景
  // 到下一次 tick 之間最多多算一則（30 秒）。靜音照規格仍計入。
  const isVisible = document.visibilityState === "visible";

  if (channel && isPlaying && isVisible) {
    console.log(`[Bmad] Heartbeat: watching ${channel}`);

    try {
      // 不帶 callback 時 MV3 回傳 Promise：background 不在 / 無接收端會以
      // rejection 回來，一併吞掉避免 unhandled rejection。
      const pending: unknown = chrome.runtime.sendMessage({
        type: "HEARTBEAT",
        channel: channel,
        timestamp: new Date().toISOString(),
      } satisfies HeartbeatMessage);
      if (pending instanceof Promise) pending.catch(() => {});
    } catch (error) {
      // runtime 在檢查後才失效的競態，同步 throw。
      console.warn("[Bmad] Extension context invalidated; stopping heartbeat", error);
      stopHeartbeat();
      return;
    }

    lastChannel = channel;
  } else if (lastChannel) {
    // 停止觀看時也通知一下
    console.log(`[Bmad] Stopped watching ${lastChannel}`);
    lastChannel = null;
  }
}

// 啟動 Heartbeat 定時器 (只在 Twitch)
if (window.location.hostname.includes("twitch.tv")) {
  console.log("[Bmad] Content Script loaded on Twitch");
  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
  // 初始執行一次
  setTimeout(sendHeartbeat, 3000);
}

// 通知網頁 Extension 已安裝
// P0 Security: Only send to allowed origins
if (ALLOWED_ORIGINS.some((origin) => window.location.origin === origin)) {
  console.log("[Bmad] Content Script loaded on Bmad site");
  // P0 Security: Use specific origin instead of "*"
  window.postMessage({ type: "BMAD_EXTENSION_READY" }, window.location.origin);
}
