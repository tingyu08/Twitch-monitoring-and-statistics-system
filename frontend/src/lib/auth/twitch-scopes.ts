/**
 * Twitch OAuth 登入時請求的 scope 清單（前端登入路由用）。
 *
 * 第 2 輪審查 H3：後端第 1 輪已把 scope 縮減成 7 個
 * （`backend/src/modules/auth/twitch-oauth.client.ts` 的 TWITCH_LOGIN_SCOPES），
 * 但前端登入路由還在要 13 個舊 scope，使用者實際授權的是舊清單。
 * 這裡是前端的同一份清單——兩個套件無法共用程式碼，改動時兩邊要一起改；
 * 測試檔會釘住這份清單，後端 exchange 時也會對超出清單的 scope 記 warn。
 *
 * 只列實際有用的 scope：channel:read:subscriptions
 * （收益）、channel:manage:broadcast（快速操作中心）、bits:read（EventSub
 * channel.cheer 訂閱前提）、chat:read（聊天監聽）、chat:edit（非 readOnly
 * ChatClient 連線時要求同時有 chat:read 與 chat:edit）、user:read:follows
 * （追蹤同步）。已移除未使用的 scope：analytics:read:games、
 * analytics:read:extensions、user:read:subscriptions、
 * user:read:blocked_users、user:manage:blocked_users、whispers:read。
 *
 * 第 6 輪審查 CR：移除 user:read:email（email 從未使用；/helix/users 不需
 * 該 scope 也會回 id/login/display_name/profile_image_url），與後端同步。
 */
export const TWITCH_LOGIN_SCOPES: readonly string[] = [
  // 實況主權限
  "channel:read:subscriptions",
  // Epic 4: 快速操作中心
  "channel:manage:broadcast", // 編輯標題/分類/標籤
  "bits:read", // 讀取 Bits 贊助
  // 觀眾權限
  "chat:read",
  "chat:edit",
  "user:read:follows", // Story 3.6: 追蹤同步
];
