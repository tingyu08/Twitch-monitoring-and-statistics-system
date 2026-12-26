/**
 * Twurple Chat 型別。
 *
 * 直接別名 @twurple/chat 真型別：onX 是 EventBinder 屬性、
 * onSub/onResub/onSubGift/onRaid 的 msg 是 UserNotice，套件升版
 * 改形狀時編譯期就紅，不需雙重斷言。type-only import 編譯後消失，
 * 執行期仍走 esm-import 動態載入。
 */
import type {
  ChatClient,
  ChatMessage,
  ChatRaidInfo,
  ChatSubGiftInfo,
  ChatSubInfo,
  ChatUser,
  UserNotice,
} from "@twurple/chat";

/** 一般聊天訊息（onMessage/onAction 的 msg）。 */
export type TwitchChatMessage = ChatMessage;
/** 訂閱/續訂/贈訂/Raid 事件的 msg（UserNotice，無 bits）。 */
export type TwitchUserNotice = UserNotice;
export type TwitchUserInfo = ChatUser;
export type TwitchSubInfo = ChatSubInfo;
export type TwitchGiftSubInfo = ChatSubGiftInfo;
export type TwitchRaidInfo = ChatRaidInfo;

/**
 * 本服務實際用到的 ChatClient 入口（Pick 真型別，不手寫簽名）。
 * 測試 fake 須補齊全部入口，缺方法在編譯期就紅，不再靠
 * `?.`/typeof 守衛靜默略過（onAuthenticationSuccess 缺席會讓
 * isConnected 永遠 false、onAuthenticationFailure 缺席會讓
 * token 失效不標 invalid）。
 */
export type ChatClientInterface = Pick<
  ChatClient,
  | "connect"
  | "join"
  | "part"
  | "quit"
  | "onAction"
  | "onMessage"
  | "onSub"
  | "onResub"
  | "onSubGift"
  | "onRaid"
  | "onDisconnect"
  | "onConnect"
  | "onAuthenticationSuccess"
  | "onAuthenticationFailure"
  | "onTokenFetchFailure"
>;
