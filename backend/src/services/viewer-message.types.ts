import { ParsedMessage, RawChatMessage } from "../utils/message-parser";
import { type MessageTypeValue } from "../types/db-values";

// ADM（rescore-2 #1）：自 viewer-message.repository 拆出，行為與原版完全相同。
// 只放跨模組共用型別與真正共用的常數；單一使用者常數跟著使用者模組走。

// 可以接受 ParsedMessage 或 RawChatMessage
export type MessageInput = ParsedMessage | RawChatMessage;

export const BUFFER_OVERFLOW_WARN_INTERVAL_MS = 30 * 1000;
export const CACHE_NULL_SENTINEL = "__NULL__";

export interface BufferedMessage {
  viewerId: string | null;
  twitchUserId?: string;
  displayName?: string | null;
  channelId: string | null;
  channelName?: string;
  // AEQ #57：原文不落地；此欄只保留空字串供無 fingerprint 的
  // fallback 去重材料形狀不變，DB 已不再寫 messageText/badges/emotesUsed。
  messageText: string;
  messageType: MessageTypeValue;
  timestamp: Date;
  bitsAmount: number | null;
  emoteCount: number;
  retryCount: number;
  // 暫時性錯誤專用退避計數（不消耗丟棄上限，但拉長重試間隔）
  transientAttempts?: number;
  fingerprint?: string;
}

export type ViewerLookupResult =
  { kind: "found"; viewerId: string } | { kind: "skip" } | { kind: "unknown" };

// WH（PERF-3）：微批次 lookup 的單一 id 條目。epoch 在派送（呼叫 findMany）
// 當下同步記錄、不可由各 waiter 進佇列時各自記：查詢進行中同意/失效後才
// 併入的 waiter 若記新 epoch，會把舊快照結果當新鮮、寫入 10 分鐘 sentinel
// 靜默丟棄剛同意者的訊息（GP/GS 舊 bug 的微批次版）。進行中條目只有
// epoch 與目前相同才可合併，否則另排新條目。
export interface ViewerLookupEntry {
  twitchUserId: string;
  epoch: number | null; // null = 還在佇列、未派送
  promise: Promise<ViewerLookupResult>;
  resolve: (result: ViewerLookupResult) => void;
}

export interface WatchTimeRecalculationTarget {
  viewerId: string;
  channelId: string;
  date: Date;
  attempts?: number;
  // 暫時性 DB 錯誤專用計數，不消耗 attempts 上限，另設較高上限防誤判毒丸無限重試
  transientAttempts?: number;
}

// flushBatch 拆分後的階段型別。resolveChannelIds /
// resolveViewerIds 已保證 viewerId / channelId 非空，dedupeBatch 補上
// fingerprint，三者齊備的訊息才進 tx。
export type FlushMessage = BufferedMessage & {
  viewerId: string;
  channelId: string;
  fingerprint: string;
};

export interface MessageAggIncrement {
  viewerId: string;
  channelId: string;
  date: Date;
  totalMessages: number;
  chatMessages: number;
  subscriptions: number;
  cheers: number;
  giftSubs: number;
  raids: number;
  totalBits: number;
}

export interface DailyStatIncrement {
  viewerId: string;
  channelId: string;
  date: Date;
  messageCount: number;
  emoteCount: number;
}

export interface LifetimeIncrement {
  viewerId: string;
  channelId: string;
  totalMessages: number;
  totalChatMessages: number;
  totalSubscriptions: number;
  totalCheers: number;
  totalBits: number;
}

export interface BatchIncrements {
  watchTimeTargets: Map<string, WatchTimeRecalculationTarget>;
  messageAggIncrements: Map<string, MessageAggIncrement>;
  dailyStatIncrements: Map<string, DailyStatIncrement>;
  lifetimeIncrements: Map<string, LifetimeIncrement>;
}

export interface FlushBatchResult {
  persistedBatch: FlushMessage[];
  dailyStatIncrements: Map<string, DailyStatIncrement>;
  watchTimeTargets: Map<string, WatchTimeRecalculationTarget>;
}
