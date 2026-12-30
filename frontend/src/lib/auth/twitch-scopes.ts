/**
 * Twitch OAuth 登入 scope（前端登入路由用），與後端
 * `backend/src/utils/twitch-oauth.client.ts` 同一份定義——兩個套件
 * 無法共用程式碼，改動時兩邊要一起改，測試檔會釘住清單。
 *
 * 依 mode 請求（定案見 docs/technical/pending-decisions.md）：
 * 預設 viewer 只給 user:read:follows；mode=streamer 加實況主三項
 * （收益、快速操作中心、bits:read 為 EventSub cheer 前提）；
 * mode=bot 再加 chat:read，僅供聊天 bot 帳號（ChatClient readOnly
 * 只讀不發，不請求 chat:edit）。不請求未使用 scope 與
 * user:read:email（email 從未使用）。
 */
export const TWITCH_STREAMER_SCOPES: readonly string[] = [
  "channel:read:subscriptions",
  "channel:manage:broadcast", // 編輯標題/分類/標籤
  "bits:read", // 讀取 Bits 贊助
];
export const TWITCH_BOT_SCOPES: readonly string[] = [
  // bot 帳號連 IRC 用（readOnly，只讀不發）
  "chat:read",
];
export const TWITCH_VIEWER_SCOPES: readonly string[] = [
  "user:read:follows", // 追蹤同步
];
/** 全部 scope 全集：比對已授權範圍用，非登入預設。 */
export const TWITCH_LOGIN_SCOPES: readonly string[] = [
  ...TWITCH_STREAMER_SCOPES,
  ...TWITCH_BOT_SCOPES,
  ...TWITCH_VIEWER_SCOPES,
];

export type TwitchLoginMode = "viewer" | "streamer" | "bot";

/** 未知 mode 一律退預設 viewer（最小權限），不報錯擋登入。 */
export function parseTwitchLoginMode(value: unknown): TwitchLoginMode {
  return value === "streamer" || value === "bot" ? value : "viewer";
}

export function twitchScopesForMode(mode: TwitchLoginMode): readonly string[] {
  if (mode === "bot") {
    return [...TWITCH_VIEWER_SCOPES, ...TWITCH_STREAMER_SCOPES, ...TWITCH_BOT_SCOPES];
  }
  if (mode === "streamer") {
    return [...TWITCH_VIEWER_SCOPES, ...TWITCH_STREAMER_SCOPES];
  }
  return TWITCH_VIEWER_SCOPES;
}

/**
 * 已授權 scope 是否缺實況主功能所需項目（升級與重新授權提示判定）。
 * 空陣列表示沒有可用的 token，也算缺。
 */
export function missingStreamerScopes(granted: readonly string[] | null | undefined): boolean {
  if (!granted) return false; // 未知不提示，避免誤報
  return TWITCH_STREAMER_SCOPES.some((scope) => !granted.includes(scope));
}

/** 追蹤清單是否因缺授權而停止同步。空陣列與未知的語意同上。 */
export function missingViewerScopes(granted: readonly string[] | null | undefined): boolean {
  if (!granted) return false;
  return TWITCH_VIEWER_SCOPES.some((scope) => !granted.includes(scope));
}
