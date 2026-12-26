/**
 * Twitch OAuth 登入時請求的 scope 清單（前端登入路由用）。
 *
 * 與後端 `backend/src/utils/twitch-oauth.client.ts` 的
 * TWITCH_LOGIN_SCOPES 是同一份清單（共 6 個）——兩個套件無法共用
 * 程式碼，改動時兩邊要一起改；測試檔會釘住這份清單，後端 exchange
 * 時也會對超出清單的 scope 記 warn。
 *
 * 只列實際有用的 scope：channel:read:subscriptions
 * （收益）、channel:manage:broadcast（快速操作中心）、bits:read（EventSub
 * channel.cheer 訂閱前提）、chat:read（聊天監聽）、chat:edit（非 readOnly
 * ChatClient 連線時要求同時有 chat:read 與 chat:edit）、user:read:follows
 * （追蹤同步）。不請求未使用的 scope（analytics、subscriptions、
 * blocked_users、whispers 等）；也不請求 user:read:email（email
 * 從未使用，/helix/users 不需該 scope 也會回
 * id/login/display_name/profile_image_url）。
 */
// 與後端同步拆三組，登入仍請求聯集
// （順序與內容不變）。拆分切換待使用者拍板，見
// docs/technical/pending-decisions.md。
export const TWITCH_STREAMER_SCOPES: readonly string[] = [
  "channel:read:subscriptions",
  // Epic 4: 快速操作中心
  "channel:manage:broadcast", // 編輯標題/分類/標籤
  "bits:read", // 讀取 Bits 贊助
];
export const TWITCH_BOT_SCOPES: readonly string[] = [
  // bot 帳號連 IRC 用，目前由每個登入者的 token 代替
  "chat:read",
  "chat:edit",
];
export const TWITCH_VIEWER_SCOPES: readonly string[] = [
  "user:read:follows", // Story 3.6: 追蹤同步
];
export const TWITCH_LOGIN_SCOPES: readonly string[] = [
  ...TWITCH_STREAMER_SCOPES,
  ...TWITCH_BOT_SCOPES,
  ...TWITCH_VIEWER_SCOPES,
];
