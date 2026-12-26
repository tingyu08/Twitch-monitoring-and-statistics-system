/**
 * ADS（rescore-2 #79）：Socket.IO 事件型別契約（wire 形狀）。
 *
 * 本檔在 backend/src/types/socket-events.ts 與
 * frontend/src/lib/socket-events.ts 各有一份，內容必須逐字相同
 * （repo 無 shared package，跨包 import 會牽動 backend rootDir、
 * Dockerfile 與部署偵測）；backend 的
 * socket-events-contract.test.ts 以全文比對鎖定，改一邊必須同步另一邊。
 *
 * startedAt 是 wire 上的 ISO 字串或 null：後端 job 的
 * ChangedChannelUpdate.startedAt 為 Date | null，gateway 出口統一
 * 正規化（Invalid Date → null），前端不得再宣告成必填 string。
 * runtime 守衛在前端另檔（socket-event-guards.ts），不進契約檔，
 * 否則兩份無法逐字比對。
 */

export interface ConnectedPayload {
  socketId: string;
}

export interface StatsUpdatePayload {
  channelId: string;
  messageCountDelta: number;
}

export interface StatsUpdateBatchPayload {
  updates: StatsUpdatePayload[];
}

export interface StreamOnlinePayload {
  channelId: string;
  channelName: string;
  twitchChannelId?: string;
  /** 僅 EventSub 路徑帶；job 路徑不帶。 */
  displayName?: string;
  /** 僅 job（Helix 輪詢）路徑帶；EventSub 路徑不帶。 */
  title?: string;
  gameName?: string;
  viewerCount?: number;
  startedAt: string | null;
  /** false = 防抖擋下通知、只同步狀態，前端不跳 toast。 */
  notify?: boolean;
}

export interface StreamOfflinePayload {
  channelId: string;
  channelName: string;
  twitchChannelId?: string;
  /** 僅 EventSub 路徑帶。 */
  durationSeconds?: number;
}

export interface ChannelUpdatePayload {
  channelId?: string;
  channelName?: string;
  twitchChannelId?: string;
  title?: string;
  gameName?: string;
  viewerCount?: number;
  startedAt?: string | null;
}

export interface ChatHeatPayload {
  channelId: string;
  channelName: string;
  heatLevel: number;
}

export interface StreamRaidPayload {
  channelId: string;
  channelName: string;
  raider: string;
  viewers: number;
}

/** server → client 事件表。 */
export interface ServerToClientEvents {
  connected: (payload: ConnectedPayload) => void;
  "stats-update": (payload: StatsUpdatePayload) => void;
  "stats-update-batch": (payload: StatsUpdateBatchPayload) => void;
  "stream.online": (payload: StreamOnlinePayload) => void;
  "stream.offline": (payload: StreamOfflinePayload) => void;
  "channel.update": (payload: ChannelUpdatePayload) => void;
  "chat.heat": (payload: ChatHeatPayload) => void;
  "stream.raid": (payload: StreamRaidPayload) => void;
}

/** client → server 事件表。join-viewer 已棄用，後端忽略 payload。 */
export interface ClientToServerEvents {
  "join-channel": (channelId: string) => void;
  "leave-channel": (channelId: string) => void;
  "join-viewer": (payload?: unknown) => void;
}
