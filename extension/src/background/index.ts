/**
 * Bmad Extension - Background Service Worker
 *
 * 職責：
 * 1. 接收 Content Script 的 Token 並存儲
 * 2. 聚合 Heartbeat 並發送到後端 API
 */

// ============ 常數定義 ============
// 第 1 輪審查 #7：後端位址由建置期注入的 __API_ORIGIN__ 決定（見 vite.config.ts），
// 與 manifest 的 host_permissions 同一個正規化過的 origin，不再寫死也不 fallback。
// 正式建置沒設 VITE_API_BASE_URL 會直接失敗。
// __API_ORIGIN__ 由 vite.config.ts 以 define 注入，型別見 src/vite-env.d.ts。
const API_BASE_URL = __API_ORIGIN__;
const SUBMIT_ALARM_NAME = "bmad-submit-session";
const SUBMIT_INTERVAL_MINUTES = 1; // chrome.alarms 最小間隔為 1 分鐘
const MAX_RETRY_ATTEMPTS = 3;
const PENDING_SESSIONS_KEY = "bmadPendingSessions";
const VIEWER_ID_KEY = "bmadViewerId";

// 第 2 輪審查 M2 + L5：dashboard 來源白名單（與 content script 的 ALLOWED_ORIGINS
// 相同）。background 的 SYNC_TOKEN / LOGOUT 只接受這些來源的訊息，縱深防禦。
// localhost 只在開發模式信任（與 manifest 一致）。
const DASHBOARD_ORIGINS = [
  ...(import.meta.env.MODE === "development" ? ["http://localhost:3000"] : []),
  "https://twitch-monitoring-and-statistics-sy.vercel.app",
  "https://twitch-monitoring-and-statistics-system.vercel.app",
];

// ============ 類型定義 ============
interface WatchSession {
  channel: string;
  startTime: string;
  heartbeatCount: number;
  /**
   * 蓋章（第 2 輪審查 M2）：這個 session 屬於哪位 viewer。
   * null 表示記錄時沒有可歸屬的 token（例如 token 過期後、登出後），
   * 送出時直接丟棄，絕不上傳給下一個登入者。
   */
  viewerId: string | null;
}

interface PendingSession extends WatchSession {
  retryCount: number;
}

// ============ 狀態管理 ============
let currentSession: WatchSession | null = null;
let authToken: string | null = null;
/**
 * 目前使用者的 viewerId（第 2 輪審查 M2）。
 * SYNC_TOKEN 時從 token 解碼後持久化；401 只清 token、不清它，新 session
 * 繼續用它蓋章（7 天 token 過期後、使用者還沒回 dashboard 之前的觀看紀錄
 * 才不會遺失）；只有 BMAD_LOGOUT 或 SYNC 進來另一個人時才清掉。
 */
let bmadViewerId: string | null = null;
/**
 * pending 寫回的 epoch（第 2 輪審查 M2）：LOGOUT 或換人時 +1。
 * retryPendingSessions 最後寫回前 epoch 變了就放棄寫回，避免把剛清掉的
 * pending 又寫回來。
 */
let sessionEpoch = 0;
/** retryPendingSessions 的 in-flight guard：initialize() 在模組載入與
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
    const payloadB64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payloadB64.padEnd(Math.ceil(payloadB64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { viewerId?: unknown };
    return typeof payload.viewerId === "string" ? payload.viewerId : null;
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

// ============ 初始化 ============
async function initialize() {
  // 載入 Token 和 Session 狀態
  const result = await chrome.storage.local.get([
    "bmadToken",
    "bmadCurrentSession",
    VIEWER_ID_KEY,
  ]) as {
    bmadToken?: string;
    bmadCurrentSession?: WatchSession;
    bmadViewerId?: string;
  };

  if (result.bmadToken && typeof result.bmadToken === "string") {
    authToken = result.bmadToken;
    console.log("[Bmad BG] Token loaded from storage");
  }

  if (result.bmadViewerId && typeof result.bmadViewerId === "string") {
    bmadViewerId = result.bmadViewerId;
  }

  // P0 Fix: 恢復之前的 session 狀態（Service Worker 可能被暫停）
  if (result.bmadCurrentSession && typeof result.bmadCurrentSession === "object") {
    // 舊版 storage 的 session 沒有 viewerId，一律視為 null（送出時丟棄），
    // 不要用現有 token 去補章：舊 session 不一定屬於目前這個 token 的主人，
    // 因為 SYNC_TOKEN 以前是靜默換 token 的。
    currentSession = {
      ...result.bmadCurrentSession,
      viewerId: result.bmadCurrentSession.viewerId ?? null,
    };
    console.log("[Bmad BG] Session restored:", currentSession?.channel);
  }

  // 處理之前失敗的 pending sessions
  await retryPendingSessions();

  // 設定定時提交 alarm（取代 setInterval）
  await setupSubmitAlarm();
}

// P1 Fix: 使用 chrome.alarms 取代 setInterval（MV3 Service Worker 相容）
async function setupSubmitAlarm() {
  // 先清除舊的 alarm
  await chrome.alarms.clear(SUBMIT_ALARM_NAME);

  // 建立週期性 alarm
  chrome.alarms.create(SUBMIT_ALARM_NAME, {
    delayInMinutes: SUBMIT_INTERVAL_MINUTES,
    periodInMinutes: SUBMIT_INTERVAL_MINUTES,
  });

  console.log("[Bmad BG] Submit alarm set");
}

// 處理 alarm 觸發
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SUBMIT_ALARM_NAME) {
    await handlePeriodicSubmit();
  }
});

async function handlePeriodicSubmit() {
  if (currentSession && currentSession.heartbeatCount > 0) {
    const sessionToSubmit = { ...currentSession };

    // 重置計數但保留 session
    currentSession.heartbeatCount = 0;
    currentSession.startTime = new Date().toISOString();
    await persistCurrentSession();

    await submitSessionWithRetry(sessionToSubmit);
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
 * 換人時丟棄不屬於新使用者的 session（第 2 輪審查 M2）。
 * 只保留蓋著新 viewerId 章的 pending；currentSession 若是別人的章也清掉。
 * 這只是清潔，不能當成保證——真正的防線是送出前的歸屬檢查。
 */
async function dropSessionsForOtherViewer(nextViewerId: string): Promise<void> {
  const result = await chrome.storage.local.get([PENDING_SESSIONS_KEY]);
  const stored = result[PENDING_SESSIONS_KEY];
  const pendingSessions: PendingSession[] = Array.isArray(stored) ? stored : [];
  const kept = pendingSessions.filter((s) => s.viewerId === nextViewerId);
  if (kept.length !== pendingSessions.length) {
    console.log(
      `[Bmad BG] Dropped ${pendingSessions.length - kept.length} pending sessions of another viewer`
    );
    await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: kept });
  }
  if (currentSession && currentSession.viewerId !== nextViewerId) {
    currentSession = null;
    await persistCurrentSession();
  }
}

/** 登出清理（第 2 輪審查 M2）：清掉 token、viewerId、currentSession 與全部 pending。 */
async function handleLogout(): Promise<void> {
  sessionEpoch++;
  authToken = null;
  bmadViewerId = null;
  currentSession = null;
  await chrome.storage.local.remove([
    "bmadToken",
    VIEWER_ID_KEY,
    "bmadCurrentSession",
    PENDING_SESSIONS_KEY,
  ]);
  console.log("[Bmad BG] Logged out, token and sessions cleared");
}

// ============ 訊息處理 ============
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "SYNC_TOKEN") {
    // P1 Fix: 驗證 Token 格式（基本 JWT 格式檢查）
    if (typeof message.token === "string" && message.token.split(".").length === 3) {
      // 第 2 輪審查 M2：解不出 viewerId 的 token 不要存進 authToken，否則會出現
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
        authToken = message.token;
        bmadViewerId = nextViewerId;
        chrome.storage.local.set({
          bmadToken: message.token,
          [VIEWER_ID_KEY]: nextViewerId,
        });
        console.log("[Bmad BG] Token synced and saved");
        if (prevViewerId && prevViewerId !== nextViewerId) {
          // 換人：丟棄別人的 pending 與 currentSession（無法在新 token 下正確上傳）。
          // 同一人換 token 不動任何 session。
          sessionEpoch++;
          dropSessionsForOtherViewer(nextViewerId).then(() => {
            sendResponse({ success: true });
          });
        } else {
          sendResponse({ success: true });
        }
      }
    } else {
      console.warn("[Bmad BG] Invalid token format received");
      sendResponse({ success: false, error: "Invalid token format" });
    }
  }

  // 第 2 輪審查 M2：dashboard 登出時清掉 token、viewerId、currentSession 與
  // 全部 pending sessions，避免登出後錄的觀看紀錄上傳給下一個登入者。
  // 只在 dashboard 白名單 listener 註冊（content script 那側），Twitch 頁面
  // 收不到也轉發不了 BMAD_LOGOUT，不怕偽造。
  if (message.type === "LOGOUT") {
    if (!isDashboardSender(sender)) {
      console.warn("[Bmad BG] LOGOUT from untrusted sender, rejected");
      sendResponse({ success: false, error: "Untrusted sender" });
    } else {
      handleLogout().then(() => {
        sendResponse({ success: true });
      });
    }
  }

  if (message.type === "HEARTBEAT") {
    handleHeartbeat(message.channel, message.timestamp);
    sendResponse({ success: true });
  }

  if (message.type === "GET_STATUS") {
    sendResponse({
      isAuthenticated: !!authToken,
      currentChannel: currentSession?.channel || null,
      heartbeatCount: currentSession?.heartbeatCount || 0,
    });
  }

  return true; // 保持 sendResponse 有效
});

// ============ Heartbeat 處理 ============
// 第 1 輪審查次要項目：多分頁重複計數。每個 Twitch 分頁每 30 秒各送一次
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
  if (now - lastCounted < HEARTBEAT_DEDUP_WINDOW_MS) {
    // 同一頻道 25 秒內的重複 heartbeat（另一分頁送的），整個忽略，
    // 不能讓它切換 session 或開始新 session。
    return;
  }
  lastCountedHeartbeatAt.set(channel, now);

  if (!currentSession || currentSession.channel !== channel) {
    // 如果正在看別的頻道，先提交舊的
    if (currentSession && currentSession.heartbeatCount > 0) {
      await submitSessionWithRetry(currentSession);
    }

    // 開始新 Session（第 2 輪審查 M2：以 bmadViewerId 蓋章；401 過期後它還在，
    // 所以過期期間的 session 仍有正確的章，等本人重新同步後上傳；登出後為 null，
    // 新 session 蓋 null 章、送出時丟棄）
    currentSession = {
      channel,
      startTime: timestamp,
      heartbeatCount: 1,
      viewerId: bmadViewerId,
    };
    console.log(`[Bmad BG] New session: ${channel}`);
  } else {
    currentSession.heartbeatCount++;
    console.log(`[Bmad BG] Heartbeat #${currentSession.heartbeatCount} for ${channel}`);
  }

  // 持久化 session 狀態
  await persistCurrentSession();
}

// ============ P0 Fix: 帶重試的 Session 提交 ============
// 提交結果：呼叫端要區分「限流」與「失敗」。429 不能當成 5xx 立即重試
//（退避只有 1s/2s/4s，限流視窗是 15 分鐘，重試一定失敗），也不能當成
// 一般 4xx 丟掉——遇到 429 要原樣留 pending、不消耗重試次數。
// 第 2 輪審查 M2：dropped（無法歸屬或已換人，直接丟棄）、auth-pending
//（401 過期，比照 429 保留、不消耗重試次數，等本人重新同步後上傳）。
type SubmitStatus = "success" | "rate-limited" | "failed" | "dropped" | "auth-pending";

async function submitSessionWithRetry(
  session: WatchSession,
  retryCount: number = 0
): Promise<SubmitStatus> {
  // 每個 heartbeat 代表 30 秒
  const durationSeconds = session.heartbeatCount * 30;

  if (durationSeconds <= 0) {
    return "success"; // 沒有資料要提交
  }

  // 第 2 輪審查 M2：歸屬檢查。真正的防線在這裡（pending 寫回可能競態，
  // retryPendingSessions 的 epoch 檢查只是輔助）。handleRetry 退避後會重新
  // 進入 submit、會再檢查一次。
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
    // 重新同步後上傳；savePendingSession 會在已登出時丟棄。
    await savePendingSession(session, retryCount);
    return "auth-pending";
  }

  try {
    const response = await fetch(`${API_BASE_URL}/api/extension/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenUsed}`,
      },
      body: JSON.stringify({
        channelName: session.channel,
        timestamp: session.startTime,
        duration: durationSeconds,
      }),
    });

    if (response.ok) {
      console.log(`[Bmad BG] Submitted ${durationSeconds}s for ${session.channel}`);
      return "success";
    }

    // P0 Fix: 區分 HTTP 錯誤類型
    if (response.status === 401 || response.status === 403) {
      // 認證失敗。只在 token 沒被換過時才清除（第 2 輪審查 M2：飛行中的請求
      // 回 401 時，SYNC_TOKEN 可能已換成新使用者的 token，不能誤清）。
      // bmadViewerId 不清（401 只是過期，不是登出），新 session 繼續用它蓋章。
      // 401 不消耗重試次數：本人重新同步後就能上傳，比照 429 保留。
      console.error("[Bmad BG] Auth failed, keeping session pending without retry");
      if (authToken === tokenUsed) {
        authToken = null;
        await chrome.storage.local.remove("bmadToken");
      }
      await savePendingSession(session, retryCount);
      return "auth-pending";
    }

    if (response.status === 429) {
      // 第 1 輪審查 #7：限流不立即重試（視窗 15 分鐘，退避只有幾秒一定失敗），
      // 也不消耗重試次數；原樣存回 pending，等下一個週期再送。
      console.warn("[Bmad BG] Rate limited (429), keeping session pending without retry");
      await savePendingSession(session, retryCount);
      return "rate-limited";
    }

    if (response.status >= 500) {
      // 伺服器錯誤，進行重試
      console.warn(`[Bmad BG] Server error ${response.status}, will retry`);
      return await handleRetry(session, retryCount);
    }

    // 其他錯誤（4xx），記錄但不重試
    console.error(`[Bmad BG] Request failed with status ${response.status}`);
    return "failed";
  } catch (error) {
    // 網路錯誤，進行重試
    console.error("[Bmad BG] Network error:", error instanceof Error ? error.message : "Unknown");
    return await handleRetry(session, retryCount);
  }
}

// P0 Fix: 指數退避重試邏輯
async function handleRetry(session: WatchSession, retryCount: number): Promise<SubmitStatus> {
  if (retryCount >= MAX_RETRY_ATTEMPTS) {
    console.warn("[Bmad BG] Max retries reached, saving to pending");
    await savePendingSession(session, retryCount);
    return "failed";
  }

  // 指數退避：1s, 2s, 4s
  const delayMs = Math.pow(2, retryCount) * 1000;
  console.log(`[Bmad BG] Retrying in ${delayMs}ms (attempt ${retryCount + 1}/${MAX_RETRY_ATTEMPTS})`);

  await new Promise((resolve) => setTimeout(resolve, delayMs));
  return await submitSessionWithRetry(session, retryCount + 1);
}

// P0 Fix: 儲存失敗的 session 以便稍後重試
async function savePendingSession(session: WatchSession, retryCount: number) {
  // 第 2 輪審查 M2：只保留屬於目前 bmadViewerId 的 session。已登出
  // （bmadViewerId 為 null）或已換人時，in-flight 提交在這裡被丟棄，
  // 不會把 LOGOUT 剛清掉的 pending 又寫回來。
  if (!bmadViewerId || session.viewerId !== bmadViewerId) {
    console.warn("[Bmad BG] Dropping session not owned by current viewer");
    return;
  }

  const result = await chrome.storage.local.get([PENDING_SESSIONS_KEY]);
  const stored = result[PENDING_SESSIONS_KEY];
  const pendingSessions: PendingSession[] = Array.isArray(stored) ? stored : [];

  // 限制 pending sessions 數量，避免無限堆積
  if (pendingSessions.length >= 100) {
    pendingSessions.shift(); // 移除最舊的
  }

  pendingSessions.push({
    ...session,
    retryCount,
  });

  await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: pendingSessions });
  console.log(`[Bmad BG] Saved pending session, total: ${pendingSessions.length}`);
}

// P0 Fix: 重試之前失敗的 sessions
async function retryPendingSessions() {
  if (!authToken) {
    return; // 沒有 token 就不嘗試
  }

  const result = await chrome.storage.local.get([PENDING_SESSIONS_KEY]);
  const stored = result[PENDING_SESSIONS_KEY];
  const pendingSessions: PendingSession[] = Array.isArray(stored) ? stored : [];

  if (pendingSessions.length === 0) {
    return;
  }

  // 第 2 輪審查 M2：in-flight guard。initialize() 在模組載入與 onStartup 都
  // 會執行，兩個並行 retry 會彼此覆寫 pending。
  if (retryInFlight) {
    return;
  }
  retryInFlight = true;
  const epochAtStart = sessionEpoch;

  console.log(`[Bmad BG] Retrying ${pendingSessions.length} pending sessions`);

  const stillPending: PendingSession[] = [];

  try {
    for (let i = 0; i < pendingSessions.length; i++) {
      const session = pendingSessions[i];
      const status = await submitSessionWithRetry(session, session.retryCount);
      if (status === "rate-limited" || status === "auth-pending") {
        // 第 1 輪審查 #7：限流時立即停止，剩下的原樣保留（不消耗重試次數）。
        // submit 裡已把當筆以原 retryCount 存回 pending；這裡把當筆與剩下的
        // 一併保留，最後的 set 會覆寫 storage，不會重複。
        // 401 過期比照 429：token 失效對後面的 session 也一樣，停在這裡等
        // 本人重新同步。
        stillPending.push(session);
        for (let j = i + 1; j < pendingSessions.length; j++) {
          stillPending.push(pendingSessions[j]);
        }
        break;
      }
      if (status === "dropped") {
        // 第 2 輪審查 M2：已丟棄（無法歸屬或已換人），不再保留。
        continue;
      }
      if (status === "failed" && session.retryCount < MAX_RETRY_ATTEMPTS) {
        // 如果還沒達到最大重試次數，保留
        stillPending.push({ ...session, retryCount: session.retryCount + 1 });
      }
      // 如果成功或達到最大重試，就不再保留
    }
  } finally {
    retryInFlight = false;
  }

  // 第 2 輪審查 M2：epoch 檢查。retry 期間 LOGOUT 或換人清過 pending，
  // 寫回會把舊資料復活，放棄寫回。
  if (epochAtStart !== sessionEpoch) {
    console.log("[Bmad BG] Pending sessions changed during retry, skipping write-back");
    return;
  }

  await chrome.storage.local.set({ [PENDING_SESSIONS_KEY]: stillPending });
}

// ============ 啟動 ============
initialize().then(() => {
  console.log("[Bmad BG] Background Service Worker initialized");
});

// Service Worker 喚醒時也要初始化
chrome.runtime.onStartup.addListener(() => {
  initialize();
});
