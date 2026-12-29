/**
 * Bmad Extension - Background Service Worker
 *
 * 職責：
 * 1. 接收 Content Script 的 Token 並存儲
 * 2. 聚合 Heartbeat 並發送到後端 API
 */

import { recordField, stringField } from "./record-fields";
import { CONTENT_PING_MESSAGE, reinjectContentScripts } from "./reinject";
import { noteRecordResult, parseNotRecordedReason, trackedChannelNow } from "./tracking-status";

export { CONTENT_PING_MESSAGE, reinjectContentScripts };

// ============ 常數定義 ============
// 後端位址由建置期注入的 __API_ORIGIN__ 決定（見 vite.config.ts），
// 與 manifest 的 host_permissions 同一個正規化過的 origin，不再寫死也不 fallback。
// 正式建置沒設 VITE_API_BASE_URL 會直接失敗。
// __API_ORIGIN__ 由 vite.config.ts 以 define 注入，型別見 src/vite-env.d.ts。
import {
  HEARTBEAT_PATH,
  HEARTBEAT_RETRY_WINDOW_MS,
  type HeartbeatRequestPayload,
} from "../heartbeat-contract";
import {
  isBackgroundMessage,
  type AckResponse,
  type AuthSyncResponse,
  type LogoutMessage,
  type NotRecordedReason,
  type StatusResponse,
  type SyncTokenMessage,
} from "../messages";

const API_BASE_URL = __API_ORIGIN__;
const SUBMIT_ALARM_NAME = "bmad-submit-session";
const SUBMIT_INTERVAL_MINUTES = 1; // chrome.alarms 最小間隔為 1 分鐘
const MAX_RETRY_ATTEMPTS = 3;
const PENDING_SESSIONS_KEY = "bmadPendingSessions";
const VIEWER_ID_KEY = "bmadViewerId";
const LOGOUT_PENDING_KEY = "bmadLogoutPending";
/**
 * pending session 最長保留 24h：與後端
 * HEARTBEAT_RETRY_WINDOW_MS（heartbeat-contract.ts）一致，超過這個
 * 年齡後端也不收了。淘汰改以年齡為準，不再是 3-strike。
 */
const PENDING_SESSION_MAX_AGE_MS = HEARTBEAT_RETRY_WINDOW_MS;
// 上限要裝得下 24h 重試視窗（每分鐘一筆 = 1440），
// 原本 100 筆在 token 過期約 100 分鐘後就開始無聲丟資料。
const MAX_PENDING_SESSIONS = 1500;
// 每 tick 最多重送 15 筆：後端 heartbeatViewerLimiter 300 次/15 分鐘，
// live 提交占約 15 次/15 分鐘，15 筆/分鐘合計約 240，不會撞 429。
const MAX_PENDING_RETRY_PER_TICK = 15;

// dashboard 來源白名單（與 content script 的 ALLOWED_ORIGINS
// 相同）。background 的 SYNC_TOKEN / LOGOUT 只接受這些來源的訊息，縱深防禦。
// localhost 只在開發模式信任（與 manifest 一致）。
const DASHBOARD_ORIGINS = [
  ...(import.meta.env.MODE === "development" ? ["http://localhost:3000"] : []),
  // 只信任 README 列出的正式網域，移除 ...-system.vercel.app。
  "https://twitch-monitoring-and-statistics-sy.vercel.app",
];

// ============ 類型定義 ============
interface WatchSession {
  channel: string;
  startTime: string;
  heartbeatCount: number;
  /**
   * 蓋章：這個 session 屬於哪位 viewer。
   * null 表示記錄時沒有可歸屬的 token（例如 token 過期後、登出後），
   * 送出時直接丟棄，絕不上傳給下一個登入者。
   */
  viewerId: string | null;
  lastHeartbeatAt?: number | undefined; // 最後計入心跳時刻，顯示判準見 tracking-status
  notRecorded?: NotRecordedReason | undefined; // 上次上傳未被記錄的原因，只供 popup 標示
}

interface PendingSession extends WatchSession {
  /**
   * 唯一 id：合併寫回時用它認出「這一輪處理過的項目」。
   * 存入時以 crypto.randomUUID 產生；舊版存入的項目沒有 id，認的時候
   * fallback 用 viewerId + channel + startTime 組合鍵。
   */
  id?: string | undefined;
  /**
   * pending 期間的暫時失敗（404 / 408 / 5xx / 網路錯誤）次數：遙測用，不再是
   * 淘汰規則——淘汰改以 24h 年齡為準（見 PENDING_SESSION_MAX_AGE_MS）。
   */
  pendingAttempts: number;
}

/**
 * pending 寫入的互斥鎖：savePendingSession、retry 的合併寫回、
 * dropSessionsForOtherViewer、handleLogout 的 remove 都走這條 promise 鏈，
 * 讀-改-寫不再互相覆寫。鎖只包 storage 讀寫，絕不橫跨 fetch。
 */
let pendingWriteQueue: Promise<void> = Promise.resolve();
function withPendingLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = pendingWriteQueue.then(fn, fn);
  pendingWriteQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * SYNC_TOKEN / LOGOUT 的序列化佇列：兩個 async handler
 * 若並行，memory 與 chrome.storage 的 set/remove 順序可能交錯，登出後
 * token 復活或新登入 token 被舊 remove 刪掉。整個 auth mutation 都排隊；
 * 內部仍可使用 withPendingLock，不會死鎖（pending lock 不等 auth queue）。
 */
let authMutationQueue: Promise<void> = Promise.resolve();
function withAuthMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = authMutationQueue.then(fn, fn);
  authMutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** pending session 的認證鍵：新版用 id，舊版存入的項目 fallback 用組合鍵。 */
function pendingSessionId(session: PendingSession): string {
  return session.id ?? `${session.viewerId ?? ""}|${session.channel}|${session.startTime}`;
}

/** 過期（或 startTime 解析不出來）就當過期：後端不會收。 */
function isPendingSessionExpired(session: PendingSession): boolean {
  const startMs = Date.parse(session.startTime);
  if (Number.isNaN(startMs)) return true;
  return Date.now() - startMs > PENDING_SESSION_MAX_AGE_MS;
}

// pending 逐筆正規化：只要求 channel/startTime/heartbeatCount，其餘缺失給
// 預設（舊版無 id、缺 pendingAttempts 照常保留）；rawCount 供 kept 比對清壞項目。
async function readPendingSessions(): Promise<{ sessions: PendingSession[]; rawCount: number }> {
  const result: unknown = await chrome.storage.local.get([PENDING_SESSIONS_KEY]);
  const stored: unknown = recordField(result, PENDING_SESSIONS_KEY);
  const raw: unknown[] = Array.isArray(stored) ? stored : [];
  const sessions: PendingSession[] = [];
  for (const item of raw) {
    const channel = stringField(item, "channel");
    const startTime = stringField(item, "startTime");
    const heartbeatCount = recordField(item, "heartbeatCount");
    if (!channel || !startTime || typeof heartbeatCount !== "number") continue;
    const viewerId = recordField(item, "viewerId");
    const pendingAttempts = recordField(item, "pendingAttempts");
    sessions.push({
      channel,
      startTime,
      heartbeatCount,
      viewerId: typeof viewerId === "string" ? viewerId : null,
      id: stringField(item, "id"),
      pendingAttempts: typeof pendingAttempts === "number" ? pendingAttempts : 0,
    });
  }
  return { sessions, rawCount: raw.length };
}

// ============ 狀態管理 ============
let currentSession: WatchSession | null = null;
let authToken: string | null = null;
/**
 * 目前使用者的 viewerId。
 * SYNC_TOKEN 時從 token 解碼後持久化；401 只清 token、不清它，新 session
 * 繼續用它蓋章（7 天 token 過期後、使用者還沒回 dashboard 之前的觀看紀錄
 * 才不會遺失）；只有 BMAD_LOGOUT 或 SYNC 進來另一個人時才清掉。
 */
let bmadViewerId: string | null = null;
/**
 * pending 寫回的 epoch：LOGOUT 或換人時 +1。
 * retryPendingSessions 最後寫回前 epoch 變了就放棄寫回，避免把剛清掉的
 * pending 又寫回來。
 */
let sessionEpoch = 0;
/** retryPendingSessions 的 in-flight guard：initialize 在模組載入與
 *  onStartup 都會執行，兩個並行 retry 會彼此覆寫 pending。 */
let retryInFlight = false;

/**
 * 從 extension JWT 解出 viewerId（純函式，不驗簽名，只做路由判斷；
 * server 收到後仍會完整驗證）。
 * 解不出字串型 viewerId 回傳 null。
 */
export function decodeTokenViewerId(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payloadB64 = (parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = payloadB64.padEnd(Math.ceil(payloadB64.length / 4) * 4, "=");
    const payload: unknown = JSON.parse(atob(padded));
    const viewerId = recordField(payload, "viewerId");
    return typeof viewerId === "string" ? viewerId : null;
  } catch {
    return null;
  }
}

/** sender 是否來自 dashboard 頁面（content script 轉發的訊息才有 sender.url）。 */
function isDashboardSender(sender: chrome.runtime.MessageSender): boolean {
  if (!sender.url) return false;
  try {
    return DASHBOARD_ORIGINS.includes(new URL(sender.url).origin);
  } catch {
    return false;
  }
}

// storage.local 預設 access level 是
// TRUSTED_AND_UNTRUSTED_CONTEXTS，注入 twitch.tv / dashboard 的 content
// script 也能讀 bmadToken。content script 與 popup 都不直接讀 storage
// （只經 sendMessage），收緊為 TRUSTED_CONTEXTS 只剩 Service Worker 與 popup 能讀，
// 行為不變。Service Worker 每次啟動都評估模組，top-level 呼叫即可覆蓋冷啟動；
// 不放進 ready 鏈，失敗也不擋狀態載入。舊版 Chrome 無此 API 時 warn
// 留痕（此時 token 仍是預設存取層級，不假裝受保護）。
if (typeof chrome.storage.local.setAccessLevel === "function") {
  chrome.storage.local
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch((error) => console.warn("[Bmad BG] Failed to restrict storage access level", error));
} else {
  console.warn(
    "[Bmad BG] chrome.storage.local.setAccessLevel unavailable; token storage not restricted"
  );
}

// ============ 初始化 ============
// loadState 只做 storage 讀取 + 寫回；重試 pending 與設定 alarm
// 不在裡面——retryPendingSessions 在後端掛掉時可能跑好幾分鐘，冷啟動的
// LOGOUT / HEARTBEAT 不能等它。
async function loadState(): Promise<void> {
  // 載入 Token 和 Session 狀態
  const result: unknown = await chrome.storage.local.get([
    "bmadToken",
    "bmadCurrentSession",
    VIEWER_ID_KEY,
    LOGOUT_PENDING_KEY,
  ]);

  // 上次登出 storage 刪除失敗留下的旗標——不讀回舊 token，重試清除
  if (recordField(result, LOGOUT_PENDING_KEY)) {
    await chrome.storage.local
      .remove([
        "bmadToken",
        VIEWER_ID_KEY,
        "bmadCurrentSession",
        PENDING_SESSIONS_KEY,
        LOGOUT_PENDING_KEY,
      ])
      .catch(() => undefined);
    return;
  }

  const storedToken = stringField(result, "bmadToken");
  if (storedToken) {
    authToken = storedToken;
    console.log("[Bmad BG] Token loaded from storage");
  }

  const storedViewerId = stringField(result, VIEWER_ID_KEY);
  if (storedViewerId) {
    bmadViewerId = storedViewerId;
  }

  // 恢復之前的 session 狀態（Service Worker 可能被暫停）
  const storedSession: unknown = recordField(result, "bmadCurrentSession");
  const sessionChannel = stringField(storedSession, "channel");
  const sessionStartTime = stringField(storedSession, "startTime");
  const sessionHeartbeatCount = recordField(storedSession, "heartbeatCount");
  if (sessionChannel && sessionStartTime && typeof sessionHeartbeatCount === "number") {
    // 舊版 storage 的 session 沒有 viewerId，一律視為 null（送出時丟棄），
    // 不要用現有 token 去補章：舊 session 不一定屬於目前這個 token 的主人，
    // 因為 SYNC_TOKEN 以前是靜默換 token 的。
    const sessionViewerId = recordField(storedSession, "viewerId");
    const sessionLastHeartbeatAt = recordField(storedSession, "lastHeartbeatAt");
    currentSession = {
      channel: sessionChannel,
      startTime: sessionStartTime,
      heartbeatCount: sessionHeartbeatCount,
      viewerId: typeof sessionViewerId === "string" ? sessionViewerId : null,
      lastHeartbeatAt:
        typeof sessionLastHeartbeatAt === "number" ? sessionLastHeartbeatAt : undefined,
      notRecorded: parseNotRecordedReason(recordField(storedSession, "notRecorded")),
    };
    console.log("[Bmad BG] Session restored:", currentSession?.channel);
  }
}

/**
 * ready 只 gate loadState。所有訊息 / alarm handler 都先
 * await ready，冷啟動時不會在讀取完成前用舊狀態覆寫剛處理完的登出 / 換人。
 * loadState 失敗時 ready 也不會一直 rejected（catch 後 resolve），handler
 * 仍能跑，只是用空狀態開始。
 * 注意：這個 const 必須放在 addListener 之前。MV3 service worker 是同步
 * 評估完整個模組才交付喚醒它的事件，所以 callback 不可能在 const 還沒
 * 賦值前執行（沒有 TDZ 洞）；放前面只是讓未來重構也不會踩到。
 */
const ready: Promise<void> = loadState().catch((error) => {
  console.error("[Bmad BG] Failed to load state", error);
});

/** initialize 只跑一次：模組載入與 onStartup 共用同一個 promise。 */
let initializePromise: Promise<void> | null = null;
function initialize(): Promise<void> {
  if (initializePromise) return initializePromise;
  initializePromise = (async () => {
    await ready;
    await setupSubmitAlarm();
    await retryPendingSessions();
  })();
  // 失敗清快取，否則 onStartup 永遠拿到同一個 rejected promise。
  initializePromise.catch(() => {
    initializePromise = null;
  });
  return initializePromise;
}

// 使用 chrome.alarms 取代 setInterval（MV3 Service Worker 相容）
// 只在 alarm 不存在時建立。heartbeat 每 30 秒會喚醒可能被暫停
// 的 worker，每次載入都 clear + 重建會一直把 alarm 往後推、永遠不觸發。
async function setupSubmitAlarm() {
  const existing = await chrome.alarms.get(SUBMIT_ALARM_NAME);
  if (existing) {
    console.log("[Bmad BG] Submit alarm already exists");
    return;
  }

  // 建立週期性 alarm（await 而非 .catch：minimum_chrome_version 103，
  // alarms.create 到 111 才回 Promise，舊版 .catch 會直接 throw）
  await chrome.alarms.create(SUBMIT_ALARM_NAME, {
    delayInMinutes: SUBMIT_INTERVAL_MINUTES,
    periodInMinutes: SUBMIT_INTERVAL_MINUTES,
  });

  console.log("[Bmad BG] Submit alarm set");
}

// 處理 alarm 觸發
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SUBMIT_ALARM_NAME) {
    void (async () => {
      // 等 loadState 完成再處理，冷啟動時不拿空狀態送。
      await ready;
      await handlePeriodicSubmit();
    })().catch((error) => {
      console.error("[Bmad BG] Periodic submit failed", error);
    });
  }
});

// 落盤失敗（配額等）不可擋送出——catch 後回 null 照樣送，
// 比「先送後存、worker 被殺遺失」不更糟。
async function savePendingBestEffort(session: WatchSession): Promise<string | null> {
  try {
    return await savePendingSession(session);
  } catch (error) {
    console.warn("[Bmad BG] Failed to persist pending session, submitting anyway", error);
    return null;
  }
}

async function handlePeriodicSubmit() {
  if (currentSession && currentSession.heartbeatCount > 0) {
    const sessionToSubmit = { ...currentSession };

    // 先落盤 pending 再重置 current 並送出。舊順序先寫
    // current（已重置）才存 pending，兩步之間 worker 被殺舊段遺失。
    // 只有暫時性失敗、限流、認證過期才留 pending；成功/永久失敗移除。
    const pendingId = await savePendingBestEffort(sessionToSubmit);
    currentSession.heartbeatCount = 0;
    currentSession.startTime = new Date().toISOString();
    await persistCurrentSession();
    const status = await submitWithBackoff(sessionToSubmit);
    if (
      pendingId &&
      status !== "transient" &&
      status !== "rate-limited" &&
      status !== "auth-pending"
    ) {
      await removePendingSession(pendingId);
    }
    if (status === "rate-limited") {
      // 剛被 429，同一 tick 再跑 pending 重試等於立刻
      // 再打一次被限流的端點，違反「429 不立即重試」。整輪跳過，
      // 下一個 alarm tick 再試（attempts 本來就不消耗）。
      return;
    }
  }

  // 也嘗試重試之前失敗的 sessions
  await retryPendingSessions();
}

// ============ Session 持久化 ============
async function persistCurrentSession() {
  if (currentSession) {
    await chrome.storage.local.set({ bmadCurrentSession: currentSession });
  } else {
    await chrome.storage.local.remove("bmadCurrentSession");
  }
}

/**
 * 換人時丟棄不屬於新使用者的 session。
 * 只保留蓋著新 viewerId 章的 pending；currentSession 若是別人的章也清掉。
 * 這只是清潔，不能當成保證——真正的防線是送出前的歸屬檢查。
 */
async function dropSessionsForOtherViewer(nextViewerId: string): Promise<void> {
  // pending 的讀-改-寫走共用鎖，避免與 retry 的合併寫回
  // 或 savePendingSession 互相覆寫。
  await withPendingLock(async () => {
    const { sessions: pendingSessions, rawCount } = await readPendingSessions();
    const kept = pendingSessions.filter((s) => s.viewerId === nextViewerId);
    if (kept.length !== rawCount) {
      console.log(`[Bmad BG] Dropped ${rawCount - kept.length} pending sessions of another viewer`);
      await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: kept });
    }
  });
  if (currentSession && currentSession.viewerId !== nextViewerId) {
    currentSession = null;
    await persistCurrentSession();
  }
}

/** 登出清理：清掉 token、viewerId、currentSession 與全部 pending。 */
async function handleLogout(): Promise<void> {
  sessionEpoch++;
  // 記憶體一律先清（前端不會重試 LOGOUT，「先刪 storage」會讓
  // 刪除失敗時舊 token 留在記憶體繼續上傳）；storage 刪除失敗重試，
  // 仍失敗就留旗標，Service Worker 重啟 loadState 不讀回舊 token 並再清一次
  authToken = null;
  bmadViewerId = null;
  currentSession = null;
  const keys = ["bmadToken", VIEWER_ID_KEY, "bmadCurrentSession", PENDING_SESSIONS_KEY];
  await withPendingLock(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await chrome.storage.local.remove(keys);
        return;
      } catch (error) {
        if (attempt >= 2) {
          await chrome.storage.local.set({ [LOGOUT_PENDING_KEY]: true }).catch(() => undefined);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
  });
  console.log("[Bmad BG] Logged out, token and sessions cleared");
}

// ============ 訊息處理 ============
// listener 本身保持同步（回傳 true 讓 sendResponse 有效；
// async listener 回 Promise 在舊版 Chrome 會被當成關閉 port），本體包在
// async IIFE 裡先 await ready。HEARTBEAT 只回 ack，可以立刻回應，處理
// 本身仍等 ready。await ready 是 handleHeartbeat 之前唯一的 await，所以
// dedup 的 check-and-set 順序不受影響（見 handleHeartbeat 的註解）。
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  const messageType = stringField(message, "type");
  if (messageType === "HEARTBEAT") {
    // 畸形 HEARTBEAT（channel/timestamp 非字串或空字串）維持原行為：
    // 照回 ack、不處理。守衛通過才把欄位餵進 handleHeartbeat。
    sendResponse({ success: true } satisfies AckResponse);
    if (
      isBackgroundMessage(message) &&
      message.type === "HEARTBEAT" &&
      message.channel &&
      message.timestamp
    ) {
      // void promise 補 catch，不留 unhandled rejection。
      void ready
        .then(() => handleHeartbeat(message.channel, message.timestamp))
        .catch((error) => {
          console.error("[Bmad BG] Heartbeat handling failed", error);
        });
    }
    return true;
  }

  void (async () => {
    await ready;
    if (messageType === "SYNC_TOKEN" || messageType === "LOGOUT") {
      await withAuthMutationLock(async () => {
        await handleAuthMessage(
          { type: messageType, token: recordField(message, "token") },
          sender,
          sendResponse
        );
      });
      return;
    }
    if (messageType === "GET_STATUS") {
      sendResponse({
        isAuthenticated: !!authToken,
        // 停看後 session 還留著，顯示判準（新鮮度/分頁/歸屬）見 tracking-status
        currentChannel: await trackedChannelNow(() => currentSession),
        // 無法歸屬的 session 送出即丟棄，次數不算追蹤中
        heartbeatCount: currentSession?.viewerId ? currentSession.heartbeatCount : 0,
        notRecordedReason: currentSession?.notRecorded,
      } satisfies StatusResponse);
    }
  })().catch((error) => {
    console.error("[Bmad BG] Message handling failed", error);
    // SYNC_TOKEN 處理拋錯（如 storage 配額滿）也要回 success:false，
    // 前端走 FAILED 退避重試，而非誤判 STALE 提示重新整理
    if (messageType === "SYNC_TOKEN" || messageType === "LOGOUT") {
      try {
        sendResponse({ success: false, error: "Sync failed" } satisfies AuthSyncResponse);
      } catch {
        // port 已關閉，忽略
      }
    }
  });

  return true; // 保持 sendResponse 有效
});

async function handleAuthMessage(
  message: SyncTokenMessage | LogoutMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: AuthSyncResponse) => void
): Promise<void> {
  if (message.type === "SYNC_TOKEN") {
    // 驗證 Token 格式（基本 JWT 格式檢查）
    if (typeof message.token === "string" && message.token.split(".").length === 3) {
      // 解不出 viewerId 的 token 不要存進 authToken，否則會出現
      // 「有 token 但無法歸屬」的第三種狀態。
      const nextViewerId = decodeTokenViewerId(message.token);
      if (!nextViewerId) {
        console.warn("[Bmad BG] Token has no viewerId, rejected");
        sendResponse({ success: false, error: "Token has no viewerId" });
      } else if (!isDashboardSender(sender)) {
        console.warn("[Bmad BG] SYNC_TOKEN from untrusted sender, rejected");
        sendResponse({ success: false, error: "Untrusted sender" });
      } else {
        const prevViewerId = bmadViewerId;
        // 先寫 storage 成功才改記憶體，寫入失敗時兩邊一致，
        // Service Worker 重啟不會讀回前一個帳號的 token 造成歸屬錯誤
        await chrome.storage.local.set({
          bmadToken: message.token,
          [VIEWER_ID_KEY]: nextViewerId,
          [LOGOUT_PENDING_KEY]: false,
        });
        authToken = message.token;
        bmadViewerId = nextViewerId;
        console.log("[Bmad BG] Token synced and saved");
        if (prevViewerId && prevViewerId !== nextViewerId) {
          // 換人：丟棄別人的 pending 與 currentSession（無法在新 token 下正確上傳）。
          // 同一人換 token 不動任何 session。
          sessionEpoch++;
          await dropSessionsForOtherViewer(nextViewerId);
          sendResponse({ success: true });
        } else {
          sendResponse({ success: true });
        }
      }
    } else {
      console.warn("[Bmad BG] Invalid token format received");
      sendResponse({ success: false, error: "Invalid token format" });
    }
  }

  // dashboard 登出時清掉 token、viewerId、currentSession 與
  // 全部 pending sessions，避免登出後錄的觀看紀錄上傳給下一個登入者。
  // 只在 dashboard 白名單 listener 註冊（content script 那側），Twitch 頁面
  // 收不到也轉發不了 BMAD_LOGOUT，不怕偽造。
  if (message.type === "LOGOUT") {
    if (!isDashboardSender(sender)) {
      console.warn("[Bmad BG] LOGOUT from untrusted sender, rejected");
      sendResponse({ success: false, error: "Untrusted sender" });
    } else {
      await handleLogout();
      sendResponse({ success: true });
    }
  }
}

// ============ Heartbeat 處理 ============
// 多分頁重複計數。每個 Twitch 分頁每 30 秒各送一次
// heartbeat，兩個分頁看同一頻道會讓 heartbeatCount 兩倍速成長、提交的
// 時長跟著翻倍。同一頻道 25 秒內只計一次（分頁自己的下一次約 30 秒後才
// 到，不會誤擋；最差情況約多算 1.2 倍，實際接近 1 倍）。
// 檢查與更新必須在 handleHeartbeat 第一個 await 之前同步完成，否則切換
// session 時的 await 空檔會讓第二則 heartbeat 讀到舊狀態、把同一個
// session 送兩次。MV3 service worker 重啟後這個 map 會消失，最多多算
// 一次，可以接受。
const lastCountedHeartbeatAt = new Map<string, number>();
const HEARTBEAT_DEDUP_WINDOW_MS = 25000;

async function handleHeartbeat(channel: string, timestamp: string) {
  const now = Date.now();
  const lastCounted = lastCountedHeartbeatAt.get(channel) ?? 0;
  const elapsedMs = now - lastCounted;
  // 時鐘回撥時 elapsed 為負也 <25 秒，不加下限該頻道會
  // 被忽略到時鐘追上或 worker 重啟為止，觀看時數整段遺失。
  if (elapsedMs >= 0 && elapsedMs < HEARTBEAT_DEDUP_WINDOW_MS) {
    // 同一頻道 25 秒內的重複 heartbeat（另一分頁送的），整個忽略，
    // 不能讓它切換 session 或開始新 session。
    return;
  }
  lastCountedHeartbeatAt.set(channel, now);

  // 同頻道但時間不連續（暫停後恢復、筆電睡眠、service
  // worker 重啟後從 storage 恢復舊 session）不能沿用舊 startTime，否則
  // 觀看時間記到錯誤的 UTC 日，隔超過 24h 還會被後端以 stale 丟棄。
  // heartbeat 每 30 秒一次，預期結束時間 = startTime + count*30s，
  // 超過 90 秒沒 heartbeat 就視為新的一段，舊段走正常提交流程。
  const heartbeatGapMs =
    currentSession && currentSession.channel === channel && currentSession.heartbeatCount > 0
      ? new Date(timestamp).getTime() -
        (new Date(currentSession.startTime).getTime() + currentSession.heartbeatCount * 30 * 1000)
      : 0;

  // 章與目前 viewerId 不符（登入前以 null 章開的 session、
  // 登出後再登入同一人）也要開新 session。否則同頻道持續觀看會一直累加在
  // 舊章上、送出時永遠被當成無法歸屬丟棄。舊段仍照常走提交流程（null 章
  // 會被 submitOnce 丟棄，登入前片段不歸屬）。
  if (
    !currentSession ||
    currentSession.channel !== channel ||
    currentSession.viewerId !== bmadViewerId ||
    heartbeatGapMs > 90 * 1000
  ) {
    // 先裝新 session 再送舊的拷貝。以前是把 live 的
    // currentSession 傳進最長約 7 秒的退避，期間另一分頁的舊頻道 heartbeat
    // 會繼續累加同一個物件、新 session 也要等送完才開始。
    const previousSession = currentSession;
    currentSession = {
      channel,
      startTime: timestamp,
      heartbeatCount: 1,
      viewerId: bmadViewerId,
      lastHeartbeatAt: now,
    };
    console.log(`[Bmad BG] New session: ${channel}`);

    // 如果正在看別的頻道，提交舊的。先落盤 pending(舊)
    // → 寫入新 session → 送出 → 終態移除。舊順序先送後存，送出期間
    // 又有心跳/alarm 寫入新 session 後 worker 被殺，舊段遺失。
    // 落盤回 null（無法歸屬/配額）仍送出，讓 submitOnce 記錄丟棄原因。
    if (previousSession && previousSession.heartbeatCount > 0) {
      const pendingId = await savePendingBestEffort(previousSession);
      await persistCurrentSession();
      const status = await submitWithBackoff(previousSession);
      if (
        pendingId &&
        status !== "transient" &&
        status !== "rate-limited" &&
        status !== "auth-pending"
      ) {
        await removePendingSession(pendingId);
      }
    }
  } else if (currentSession.heartbeatCount === 0) {
    // 週期提交後 count 歸零、startTime 停在提交時刻；閒置後恢復時
    // startTime 要從這次 heartbeat 重新起算。
    currentSession.startTime = timestamp;
    currentSession.heartbeatCount = 1;
    currentSession.lastHeartbeatAt = now;
    console.log(`[Bmad BG] Heartbeat #1 for ${channel} (resumed)`);
  } else {
    currentSession.heartbeatCount++;
    currentSession.lastHeartbeatAt = now;
    console.log(`[Bmad BG] Heartbeat #${currentSession.heartbeatCount} for ${channel}`);
  }

  // 持久化 session 狀態
  await persistCurrentSession();
}

// ============ 帶重試的 Session 提交 ============
// 提交結果：呼叫端要區分「限流」與「失敗」。429 不能當成 5xx 立即重試
//（退避只有 1s/2s/4s，限流視窗是 15 分鐘，重試一定失敗），也不能當成
// 一般 4xx 丟掉——遇到 429 要原樣留 pending、不消耗重試次數。
// dropped（無法歸屬或已換人，直接丟棄）、auth-pending
//（401 過期，比照 429 保留、不消耗重試次數，等本人重新同步後上傳）。
// failed 拆成 transient（404 / 408 / 5xx / 網路錯誤，可重試）與
// rejected（其餘 4xx，永久失敗，直接丟棄），pending 迴圈靠這個區分
// 「停下來等」與「丟掉」。
type SubmitStatus =
  "success" | "rate-limited" | "transient" | "rejected" | "dropped" | "auth-pending";

/**
 * 單次提交：只做歸屬檢查 + 一次 fetch，不做退避、不存
 * pending。持久化由呼叫端負責：live 呼叫端先落盤 pending 再送，
 * 終態才移除，transient / rate-limited / auth-pending 留在
 * pending 等 alarm 重試（落盤失敗仍送出，此時暫時性失敗不會
 * 留 pending）；pending 迴圈自己是寫回的唯一寫入者。
 */
async function submitOnce(session: WatchSession): Promise<SubmitStatus> {
  // 每個 heartbeat 代表 30 秒
  const durationSeconds = session.heartbeatCount * 30;

  if (durationSeconds <= 0) {
    return "success"; // 沒有資料要提交
  }

  // 歸屬檢查。真正的防線在這裡（pending 寫回可能競態，
  // retryPendingSessions 的 epoch 檢查只是輔助）。
  if (!session.viewerId) {
    // null 章（記錄時沒有 token）無法歸屬，直接丟棄，不要認領給下一個登入者。
    console.warn("[Bmad BG] Dropping unattributed session (no viewerId stamp)");
    return "dropped";
  }
  // 記下這次提交用的 token：401 時只在它沒被換過時才清除（見下方）。
  const tokenUsed = authToken;
  if (tokenUsed) {
    const tokenViewerId = decodeTokenViewerId(tokenUsed);
    if (tokenViewerId !== session.viewerId) {
      console.warn("[Bmad BG] Dropping session stamped for another viewer");
      return "dropped";
    }
  }
  if (!tokenUsed) {
    // 沒有 token（401 過期或尚未同步）：章還在（bmadViewerId 未清），等本人
    // 重新同步後上傳；呼叫端會把它存進 pending。
    return "auth-pending";
  }

  try {
    const payload: HeartbeatRequestPayload = {
      channelName: session.channel,
      timestamp: session.startTime,
      duration: durationSeconds,
      // 送出當下的電腦時間，後端據此校正時鐘誤差；
      // 每次嘗試重新取（pending 重試也一樣，skew 與 session 年齡無關）。
      sentAt: new Date().toISOString(),
    };
    const response = await fetch(`${API_BASE_URL}${HEARTBEAT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenUsed}`,
      },
      body: JSON.stringify(payload),
      // 半開 TCP 連線會讓 fetch 永不 settle，重試與
      // pending 流程都走不到、觀看時數遺失。逾時拋 TimeoutError 進
      // catch 判 transient，走既有待送清單（後端 dedup，重送安全）。
      signal: AbortSignal.timeout(15000),
    });

    if (response.ok) {
      console.log(`[Bmad BG] Submitted ${durationSeconds}s for ${session.channel}`);
      await noteRecordResult(response, session, () => currentSession, persistCurrentSession);
      return "success";
    }

    // 區分 HTTP 錯誤類型
    if (response.status === 401 || response.status === 403) {
      // 認證失敗。只在 token 沒被換過時才清除（飛行中的請求
      // 回 401 時，SYNC_TOKEN 可能已換成新使用者的 token，不能誤清）。
      // bmadViewerId 不清（401 只是過期，不是登出），新 session 繼續用它蓋章。
      // 401 不消耗重試次數：本人重新同步後就能上傳，比照 429 保留。
      console.error("[Bmad BG] Auth failed, keeping session pending without retry");
      // 清除走 auth lock 並在鎖內重查，避免與 SYNC 的 storage.set
      // 交錯把新 token 從 storage 刪掉（記憶體與 storage 不一致）
      await withAuthMutationLock(async () => {
        if (authToken === tokenUsed) {
          authToken = null;
          await chrome.storage.local.remove("bmadToken");
        }
      });
      return "auth-pending";
    }

    if (response.status === 429) {
      // 限流不立即重試（視窗 15 分鐘，退避只有幾秒一定失敗），
      // 也不消耗重試次數；呼叫端存回 pending，等下一個週期再送。
      console.warn("[Bmad BG] Rate limited (429), keeping session pending without retry");
      return "rate-limited";
    }

    // 404（部署中/路由暫缺，後端未知路徑才回；viewer 已刪
    // 回 401、頻道不存在回 200）與 408（請求逾時）皆暫時性，留 pending
    // 重試（24h 上限有界），不再直接丟棄。
    if (response.status >= 500 || response.status === 404 || response.status === 408) {
      console.warn(
        `[Bmad BG] Transient failure ${response.status} for ${session.channel}, will retry`
      );
      return "transient";
    }

    // 其他錯誤（4xx），永久失敗，明確記錄丟棄、不重試、不留 pending。
    console.error(
      `[Bmad BG] Dropping session for ${session.channel}: permanent rejection ${response.status}`
    );
    return "rejected";
  } catch (error) {
    // 網路錯誤，暫時性失敗。
    console.error("[Bmad BG] Network error:", error instanceof Error ? error.message : "Unknown");
    return "transient";
  }
}

/**
 * Live 提交的退避：submitOnce 的 plain loop，1 + 3 次、
 * 間隔 1s/2s/4s，只重試 transient。舊的 handleRetry + 遞迴已刪除；
 * pending 迴圈不走這裡——它直接呼叫 submitOnce，一分鐘的 alarm 本身
 * 就是退避。
 */
async function submitWithBackoff(session: WatchSession): Promise<SubmitStatus> {
  let status: SubmitStatus = "transient";
  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    status = await submitOnce(session);
    if (status !== "transient") {
      return status;
    }
    if (attempt < MAX_RETRY_ATTEMPTS) {
      const delayMs = Math.pow(2, attempt) * 1000;
      console.log(
        `[Bmad BG] Retrying in ${delayMs}ms (attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS})`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return status;
}

// 儲存失敗的 session 以便稍後重試
async function savePendingSession(session: WatchSession): Promise<string | null> {
  // 讀-改-寫走共用鎖；歸屬檢查在鎖「裡面」重做一次——
  // 檢查與 get 之間若登出發生，鎖外的檢查擋不住，鎖內的才擋得住。
  // 只保留屬於目前 bmadViewerId 的 session。已登出
  // 或已換人時，in-flight 提交在這裡被丟棄，不會把 LOGOUT 剛清掉的
  // pending 又寫回來。
  let savedId: string | null = null;
  await withPendingLock(async () => {
    if (!bmadViewerId || session.viewerId !== bmadViewerId) {
      console.warn("[Bmad BG] Dropping session not owned by current viewer");
      return;
    }

    const { sessions: pendingSessions } = await readPendingSessions();

    // 限制 pending sessions 數量，避免無限堆積
    if (pendingSessions.length >= MAX_PENDING_SESSIONS) {
      pendingSessions.shift(); // 移除最舊的
    }

    savedId = crypto.randomUUID();
    pendingSessions.push({
      ...session,
      id: savedId,
      pendingAttempts: 0,
    });

    await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: pendingSessions });
    console.log(`[Bmad BG] Saved pending session, total: ${pendingSessions.length}`);
  });
  return savedId;
}

async function removePendingSession(id: string): Promise<void> {
  await withPendingLock(async () => {
    const { sessions: pendingSessions, rawCount } = await readPendingSessions();
    const kept = pendingSessions.filter((s) => pendingSessionId(s) !== id);
    if (kept.length !== rawCount) {
      await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: kept });
    }
  });
}

/**
 * 刪掉過期的 pending。retryPendingSessions 在 !authToken
 * 提早返回之前先跑它，所以登出期間的 401 pending 也會被清掉，不會無限留著。
 */
async function pruneExpiredPendingSessions(): Promise<void> {
  await withPendingLock(async () => {
    const { sessions: pendingSessions, rawCount } = await readPendingSessions();
    const kept = pendingSessions.filter((s) => !isPendingSessionExpired(s));
    if (kept.length !== rawCount) {
      console.log(`[Bmad BG] Pruned ${rawCount - kept.length} expired pending sessions`);
      await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: kept });
    }
  });
}

// 重試之前失敗的 sessions
async function retryPendingSessions() {
  // in-flight guard 必須在第一個 await 之前就設好——檢查
  // 與設定之間若有 await，兩個呼叫端可能同時通過檢查。
  if (retryInFlight) {
    return;
  }
  retryInFlight = true;
  try {
    // 先清過期（登出時也要清，才 bound 得住 401 期間的 pending）。
    await pruneExpiredPendingSessions();

    if (!authToken) {
      return; // 沒有 token 就不嘗試
    }

    const { sessions: pendingSessions } = await readPendingSessions();

    if (pendingSessions.length === 0) {
      return;
    }

    // 每 tick 只處理前 MAX_PENDING_RETRY_PER_TICK 筆，
    // processedIds 只從 slice 建，沒處理到的尾巴自然留在 fresh 裡。
    const batch = pendingSessions.slice(0, MAX_PENDING_RETRY_PER_TICK);

    const epochAtStart = sessionEpoch;
    // processedIds 只取自 batch（本輪前 MAX_PENDING_RETRY_PER_TICK 筆）：
    // 提前 break 後 batch 內沒送到的尾巴也算在內，合併寫回時先扣掉、
    // 再由 stillPending 補回，否則會出現兩次。batch 以外的待送資料
    // 不可放進來，否則會被扣掉又沒人補回而遺失。
    const processedIds = new Set(batch.map(pendingSessionId));

    console.log(`[Bmad BG] Retrying ${pendingSessions.length} pending sessions`);

    const stillPending: PendingSession[] = [];

    for (let i = 0; i < batch.length; i++) {
      const session = batch[i];
      if (!session) continue;
      if (isPendingSessionExpired(session)) {
        continue; // 迴圈期間才過期的，直接丟棄
      }

      // 每項每 tick 只 fetch 一次，不做 inline backoff——
      // 一分鐘的 alarm 本身就是退避。連續對後端打 100 次 5xx 沒有意義。
      const status = await submitOnce(session);
      if (status === "success" || status === "dropped" || status === "rejected") {
        // 成功、無法歸屬、永久 4xx：不再保留。
        continue;
      }
      if (status === "rate-limited" || status === "auth-pending") {
        // 限流時立即停止，剩下的原樣保留（不消耗重試次數）。
        // 401 過期比照 429：token 失效對後面的 session 也一樣，停在這裡等
        // 本人重新同步。
        stillPending.push(session, ...batch.slice(i + 1));
        break;
      }
      // transient（404 / 408 / 5xx / 網路錯誤）：次數 +1 後停下來，剩下的原樣保留；
      // 後端掛了，繼續打只是浪費。
      stillPending.push(
        {
          ...session,
          pendingAttempts: (session.pendingAttempts ?? 0) + 1,
        },
        ...batch.slice(i + 1)
      );
      break;
    }

    // 合併寫回（在短鎖裡做，絕不橫跨 fetch）。從最新的
    // storage 出發，扣掉這一輪處理過的項目，再補回還要留的——迴圈期間
    // savePendingSession 存進來的新項目不會被覆寫掉。
    await withPendingLock(async () => {
      // 第二層防線：寫回前 epoch 變了（迴圈期間 LOGOUT 或換人），放棄寫回，
      // 否則會把剛清掉的 pending 復活。
      if (epochAtStart !== sessionEpoch) {
        console.log("[Bmad BG] Pending sessions changed during retry, skipping write-back");
        return;
      }
      const { sessions: fresh } = await readPendingSessions();
      // 換人後留下來的只可能是新使用者的；登出後（bmadViewerId 為 null）
      // 全部丟棄，不要合併回去。
      const survivors = bmadViewerId ? stillPending.filter((s) => s.viewerId === bmadViewerId) : [];
      const merged = [...fresh.filter((s) => !processedIds.has(pendingSessionId(s))), ...survivors];
      // 上限在合併後才套用。
      while (merged.length > MAX_PENDING_SESSIONS) {
        merged.shift();
      }
      await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: merged });
    });
  } finally {
    retryInFlight = false;
  }
}

// ============ 啟動 ============
initialize()
  .then(() => console.log("[Bmad BG] Background Service Worker initialized"))
  .catch((error) => console.error("[Bmad BG] Background initialization failed", error));

// Service Worker 喚醒時也要初始化
chrome.runtime.onStartup.addListener(() => {
  initialize().catch((error) => {
    console.error("[Bmad BG] Background initialization failed", error);
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install" && details.reason !== "update") return;
  void reinjectContentScripts();
});

// 停用後再啟用 extension 不會觸發 onInstalled，已開 Twitch 分頁的
// 舊 content script 失效後無聲停止計時。service worker 每次載入（含再啟用、瀏覽器
// 啟動、閒置後喚醒）都補注入「尚無存活實例」的分頁；ping 有回應的分頁會被略過
void reinjectContentScripts({ skipLoadingTabs: true });
