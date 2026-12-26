import type { ChatClientInterface } from "../types/twurple-chat.types";

// ADT（rescore-2 #1）：自 twitch-chat.service 拆出，行為與原版完全相同。
// 跨職責（connection / channels / events）共同讀寫的連線狀態集中於此；
// 熱度與初始化專屬狀態分別由 twitch-chat-heat / twitch-chat-connection
// 元件擁有。facade 以 accessor 委派，欄位讀寫行為不變。

export interface PendingJoin {
  promise: Promise<void>;
  generation: number;
  waiters: number;
  claimed: boolean;
}

export interface ChatServiceState {
  chatClient: ChatClientInterface | null;
  channels: Set<string>;
  isConnected: boolean;
  // 協調器重試成功後補加入用
  ownChannelName: string | null;
  // 避免重複警告
  notInitializedWarned: boolean;
  reconnectInFlight: boolean;
  // 連線世代。斷線時 Twurple 清掉排隊中的 JOIN 且
  // promise 永不結束，rejoin 迴圈靠世代中止、join 靠逾時脫困。
  connectionGeneration: number;
  // 同頻道 in-flight join 共用同一 promise，
  // 避免逾時晚到 PART 把後來 join 追蹤中的頻道踢掉
  pendingJoins: Map<string, PendingJoin>;
  // 目前聊天 bot 用的 token id（auth 失敗時標記用）。
  currentTokenId: string | null;
}

export function createChatServiceState(): ChatServiceState {
  return {
    chatClient: null,
    channels: new Set(),
    isConnected: false,
    ownChannelName: null,
    notInitializedWarned: false,
    reconnectInFlight: false,
    connectionGeneration: 0,
    pendingJoins: new Map(),
    currentTokenId: null,
  };
}
