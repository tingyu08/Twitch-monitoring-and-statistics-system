import { httpClient } from "./httpClient";
import type { components } from "./openapi-types";

/**
 * 型別改由 openapi.yaml 產生（見 streamer.ts
 * 慣例）。/api/auth/me 是單一形狀 AuthMeResponse：登入 JWT 一律 role
 * streamer 且同時帶 streamerId/viewerId，原 StreamerInfo/ViewerInfo
 * oneOf 不成立。twitchUserId/displayName 為 JWTPayload 必填；
 * streamerId/viewerId/avatarUrl/channelUrl 選填（缺席時 JSON 省略）。
 * StreamerInfo/ViewerInfo 保留前端名稱，以衍生窄化表達 UI 前提。
 */
type Schemas = components["schemas"];

export type UserInfo = Schemas["AuthMeResponse"];
export type UserRole = UserInfo["role"];
export type StreamerInfo = UserInfo & { role: "streamer" };
export type ViewerInfo = UserInfo & { viewerId: string };

/**
 * /api/auth/me 回應的手寫型別守衛（frontend 無 zod）。
 * 只驗 UI 依賴的欄位、允許額外欄位。合約上 twitchUserId/
 * displayName 必填，但守衛刻意放寬、不隨產生型別收緊——守衛失敗
 * 會被 AuthContext 當登出，舊快取/e2e mock 缺欄不該把合法 session
 * 判成形狀不符；故欄位存在才驗型別，必填只有 role 與
 * viewerId/streamerId 其一。
 */
export function isUserInfo(data: unknown): data is UserInfo {
  if (!data || typeof data !== "object") return false;
  const user = data as Record<string, unknown>;
  if (user.role !== "streamer" && user.role !== "viewer") return false;
  if (typeof user.viewerId !== "string" && typeof user.streamerId !== "string") return false;
  for (const key of ["twitchUserId", "displayName", "avatarUrl", "channelUrl"] as const) {
    if (user[key] !== undefined && typeof user[key] !== "string") return false;
  }
  if (
    user.consentedAt !== undefined &&
    user.consentedAt !== null &&
    typeof user.consentedAt !== "string"
  ) {
    return false;
  }
  if (
    user.grantedScopes !== undefined &&
    user.grantedScopes !== null &&
    (!Array.isArray(user.grantedScopes) ||
      !user.grantedScopes.every((scope) => typeof scope === "string"))
  ) {
    return false;
  }
  if (
    user.consentVersion !== undefined &&
    user.consentVersion !== null &&
    typeof user.consentVersion !== "number"
  ) {
    return false;
  }
  return true;
}

/** 支援兩種格式：{ user: UserInfo } 或直接 UserInfo；形狀不符回 null。 */
export function extractUser(data: unknown): UserInfo | null {
  if (isUserInfo(data)) return data;
  if (data && typeof data === "object" && isUserInfo((data as { user?: unknown }).user)) {
    return (data as { user: UserInfo }).user;
  }
  return null;
}

// 登出狀態必須在 BMAD_LOGOUT 送出前同步生效，不能等 React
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
  return user.role === "viewer" || (user.role === "streamer" && !!user.viewerId);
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
    // 帶 code 供流程判斷，文案只呈現。
    throw Object.assign(new Error("Logging out"), { code: "LOGGING_OUT" as const });
  }

  // 使用 httpClient 以獲得超時保護；形狀守衛在 httpClient
  // 內執行，HTML/壞 JSON 由 httpClient 合成 502（暫時性、不登出）。
  const response = await httpClient<UserInfo | { user: UserInfo }>("/api/auth/me", {
    silentStatuses: [401],
    validate: (data): data is UserInfo | { user: UserInfo } => extractUser(data) !== null,
  });

  // httpClient 被 mock 時 validate 不會執行，自身檢查保留
  const user = extractUser(response);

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

// 登出補撤銷未完成時不可直接進登入流程，否則 login route 清掉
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

export type LoginRedirectMode = "viewer" | "viewerReauth" | "streamer" | "bot";

// viewerReauth 供已登入的觀眾重新授權：權限與 viewer 相同，但要帶 reauth，
// 否則登入路由會先清掉登入 cookie，使用者取消授權就被登出。
function loginPath(mode: LoginRedirectMode): string {
  if (mode === "viewer") return "/api/auth/login";
  if (mode === "viewerReauth") return "/api/auth/login?reauth=1";
  return `/api/auth/login?mode=${mode}`;
}

// 登入入口統一走這裡。/api/auth/login 是 API route（清 cookie、設
// state 後導向 Twitch OAuth），不是 Next 頁面，必須全頁導向；回傳 false
// 表示補撤銷未完成、未導向，呼叫端要給使用者提示不可無反應。
export async function startLoginRedirect(
  // scope 依 mode 請求：預設 viewer 最小權限，streamer 為升級授權
  mode: LoginRedirectMode = "viewer",
  // jsdom 的 window.location 不可 mock，導向動作留注入接縫供測試斷言路徑
  navigate: (path: string) => void = (path) => {
    // API route 全頁導向 OAuth，非 Next 頁面
    window.location.assign(path);
  }
): Promise<boolean> {
  if (!(await prepareLoginRedirect())) {
    return false;
  }
  navigate(loginPath(mode));
  return true;
}

export async function logout(): Promise<Schemas["MessageResponse"]> {
  // 先同步失效所有登出前擷取的 epoch，並阻止登出後才開始的
  // extension sync；即使 postMessage 或後端登出失敗，也不能再送舊 token。
  authEpoch += 1;
  loggedOut = true;

  // 先通知 extension 清掉 token 與待上傳 session，再打後端。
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
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json();
}
