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

export function isStreamer(user: UserInfo): user is StreamerInfo {
  return user.role === "streamer";
}

export function isViewer(user: UserInfo): user is ViewerInfo {
  return user.role === "viewer" || (user.role === "streamer" && !!(user as StreamerInfo).viewerId);
}

export async function getMe(): Promise<UserInfo> {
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
  if (response && "user" in response && response.user) {
    return response.user;
  }

  // 直接返回的 UserInfo 格式
  if (response && "role" in response) {
    return response as UserInfo;
  }

  throw new Error("Invalid response from server");
}

export async function logout(): Promise<{ message: string }> {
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
    headers: {
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json();
}
