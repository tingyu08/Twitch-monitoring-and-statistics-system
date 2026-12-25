/**
 * Twurple Chat 相關型別定義
 *
 * 用於替代 any 類型，提供更好的型別安全性
 */

/**
 * Twitch 徽章資訊 (Map-like structure)
 */
export interface TwitchBadgeInfo {
  forEach(callback: (version: string, badge: string) => void): void;
}

/**
 * Twitch 表情符號資訊 (Map-like structure)
 */
export interface TwitchEmoteOffsets {
  size: number;
  // UO：offsets 是該表情在訊息中的出現位置陣列（"start-end" 字串），
  // 長度即出現次數，不是 unknown。
  forEach(callback: (offsets: string[], emoteId: string) => void): void;
}

/**
 * Twitch 使用者資訊
 */
export interface TwitchUserInfo {
  userId: string;
  userName: string;
  displayName: string;
  badges: TwitchBadgeInfo | null;
  color?: string;
  isMod: boolean;
  isSubscriber: boolean;
  isBroadcaster: boolean;
}

/**
 * Twitch 聊天訊息
 */
export interface TwitchChatMessage {
  id: string;
  date: Date;
  userInfo: TwitchUserInfo;
  text: string;
  bits?: number;
  emoteOffsets: TwitchEmoteOffsets | null;
  isCheer: boolean;
}

/**
 * 訂閱資訊
 */
export interface TwitchSubInfo {
  displayName: string;
  message?: string;
  months?: number;
  tier?: string;
  isPrime?: boolean;
}

/**
 * 贈送訂閱資訊
 */
export interface TwitchGiftSubInfo {
  displayName: string;
  gifterDisplayName?: string;
  months?: number;
  tier?: string;
  count?: number;
}

/**
 * Raid 資訊
 */
export interface TwitchRaidInfo {
  displayName: string;
  viewerCount: number;
}

/**
 * ChatClient 介面定義
 */
export interface ChatClientInterface {
  // ZN：Twurple ChatClient.connect() 實際回傳 void（同步啟動
  // 連線），原誤寫 Promise<void> 造成 await 後假設已連線
  connect(): void;
  join(channel: string): Promise<void>;
  part(channel: string): void;
  // XY：Twurple ChatClient.quit() 實際回傳 void（@twurple/chat 型別），
  // 原誤寫 Promise<void> 造成 floating-promise 假違規
  quit(): void;
  onAction(
    handler: (channel: string, user: string, text: string, msg: TwitchChatMessage) => void
  ): void;
  onMessage(
    callback: (channel: string, user: string, text: string, msg: TwitchChatMessage) => void
  ): void;
  onSub(
    callback: (
      channel: string,
      user: string,
      subInfo: TwitchSubInfo,
      msg: TwitchChatMessage | null
    ) => void
  ): void;
  onResub(
    callback: (
      channel: string,
      user: string,
      subInfo: TwitchSubInfo,
      msg: TwitchChatMessage | null
    ) => void
  ): void;
  onSubGift(
    callback: (
      channel: string,
      user: string,
      subInfo: TwitchGiftSubInfo,
      msg: TwitchChatMessage | null
    ) => void
  ): void;
  onRaid(
    callback: (
      channel: string,
      user: string,
      raidInfo: TwitchRaidInfo,
      msg: TwitchChatMessage | null
    ) => void
  ): void;
  onDisconnect(callback: (manually: boolean, reason: Error | undefined) => void): void;
  onConnect(callback: () => void): void;
  // ZN：IRC 驗證成功事件（ircv3 onRegister），isConnected 的
  // 唯一來源；必填，缺方法不可靜默變成永久未連線
  onAuthenticationSuccess(callback: () => void): void;
  // 第 3 輪審查 M5：Twurple ChatClient 的驗證失敗事件。設為選填：舊的測試
  // fake client 沒有這個方法，呼叫端以 typeof 檢查。
  onAuthenticationFailure?(callback: (text: string, retryCount: number) => void): void;
  // 第 6 輪審查 UR：取 token 失敗事件（ircv3 隨後 quit、不自動重連）。選填同上。
  onTokenFetchFailure?(callback: (error: Error) => void): void;
}
