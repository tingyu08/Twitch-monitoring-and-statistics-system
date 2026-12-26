/**
 * Twitch 相關類型定義
 * 用於改善類型安全，減少 any 使用
 */

/**
 * Twitch Token 資料結構（來自資料庫）
 */
export interface TwitchTokenData {
  id: string;
  streamerId?: string | null;
  viewerId?: string | null;
  accessToken: string; // 已加密
  refreshToken: string | null; // 已加密
}

/**
 * Twitch OAuth Token（未加密）
 */
export interface TwitchOAuthToken {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  obtainmentTimestamp: number;
}

/**
 * Twurple RefreshingAuthProvider 刷新回調參數
 */
export interface TwurpleRefreshCallbackData {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  scope?: string[];
}

/**
 * Twitch API 錯誤（帶狀態碼）
 */
export interface TwitchApiError extends Error {
  statusCode?: number;
  status?: number;
  body?: unknown;
}
