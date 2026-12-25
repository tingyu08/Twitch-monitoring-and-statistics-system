import { httpClient } from "./httpClient";

export type UserRole = "streamer" | "viewer";

export interface StreamerInfo {
  streamerId: string;
  twitchUserId: string;
  displayName: string;
  avatarUrl: string;
  channelUrl: string;
  role: UserRole;
  viewerId?: string; // 實況主現在同時也是觀眾
  // WE/TYP-2：/api/auth/me 對 streamer 也必回這兩欄（無 viewer 身分時
  // 為 null），先前只有 ViewerInfo 有宣告。
  consentedAt?: string | null;
  consentVersion?: number | null;
}

export interface ViewerInfo {
  viewerId: string;
  twitchUserId: string;
  displayName: string;
  avatarUrl: string;
  role: UserRole;
  consentedAt?: string | null;
  consentVersion?: number | null;
}

export type UserInfo = StreamerInfo | ViewerInfo;

// 第 6 輪審查 AV：登出狀態必須在 BMAD_LOGOUT 送出前同步生效，不能等 React
// commit 後才靠 userIdRef 擋。epoch 擋登出前開始的非同步工作，loggedOut
// 擋登出後、commit 前才開始的工作；getMe 成功且期間沒有再登出時才解除。
let authEpoch = 0;
let loggedOut = false;

export function captureAuthEpoch(): number | null {
  return loggedOut ? null : authEpoch;
}

export function isAuthEpochCurrent(epoch: number): boolean {
  return !loggedOut && epoch === authEpoch;
}

export function resetAuthEpochForTests(): void {
  authEpoch = 0;
  loggedOut = false;
}

export function isStreamer(user: UserInfo): user is StreamerInfo {
  return user.role === "streamer";
}

export function isViewer(user: UserInfo): user is ViewerInfo {
  return user.role === "viewer" || (user.role === "streamer" && !!(user as StreamerInfo).viewerId);
}

export async function getMe(): Promise<UserInfo> {
  const startEpoch = authEpoch;

  // 如果正在登出過程中，阻止自動登入並嘗試完成登出
  if (typeof window !== "undefined" && localStorage.getItem("logout_pending") === "true") {
    // 嘗試再次調用登出以確保後端 Token 失效
    try {
      await logout();
      // 如果登出成功（Token 失效），清除標誌
      localStorage.removeItem("logout_pending");
    } catch {
      // 如果登出失敗，保持標誌，繼續視為未登入
    }
    throw new Error("Logging out");
  }

  // 使用 httpClient 以獲得超時保護
  const response = await httpClient<UserInfo | { user: UserInfo }>("/api/auth/me", {
    silentStatuses: [401],
  });

  // 支援兩種格式：{ user: UserInfo } 或直接 UserInfo
  let user: UserInfo | null = null;
  if (response && "user" in response && response.user) {
    user = response.user;
  } else if (response && "role" in response) {
    user = response as UserInfo;
  }

  if (!user) {
    throw new Error("Invalid response from server");
  }

  // 只有在 getMe 期間沒有發生 logout 時，成功結果才能解除登出狀態。
  // logout 前開始、logout 後才回來的舊 user 不得讓 extension sync 復活。
  if (startEpoch === authEpoch) {
    loggedOut = false;
  }

  return user;
}

// TG：登出補撤銷未完成時不可直接進登入流程，否則 login route 清掉
// refresh cookie 後舊 session 永遠撤銷不了。成功才清旗標放行。
export async function prepareLoginRedirect(): Promise<boolean> {
  if (typeof window === "undefined" || localStorage.getItem("logout_pending") !== "true") {
    return true;
  }
  try {
    await logout();
    localStorage.removeItem("logout_pending");
    return true;
  } catch {
    return false;
  }
}

export async function logout(): Promise<{ message: string }> {
  // 第 6 輪審查 AV：先同步失效所有登出前擷取的 epoch，並阻止登出後才開始的
  // extension sync；即使 postMessage 或後端登出失敗，也不能再送舊 token。
  authEpoch += 1;
  loggedOut = true;

  // 第 2 輪審查 M2：先通知 extension 清掉 token 與待上傳 session，再打後端。
  // 放在 fetch 之前，後端失敗或超時也不影響。getMe() 的 logout_pending 重試
  // 路徑也會再送一次，無害（使用者本來就是登出狀態）。
  try {
    if (typeof window !== "undefined") {
      window.postMessage({ type: "BMAD_LOGOUT" }, window.location.origin);
    }
  } catch {
    // 通知失敗不擋登出
  }

  // 調用 Next.js 代理路由，確保 Cookie 被正確清除
  // 不再直接調用後端，因為跨域 Cookie 清除在某些瀏覽器環境下不穩定
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000), // TA
  });

  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json();
}
