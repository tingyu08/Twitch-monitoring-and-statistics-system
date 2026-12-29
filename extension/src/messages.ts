/**
 * Extension 內部訊息判別聯集。
 *
 * background onMessage 收 unknown，送出端（content/popup）與接收端
 * 共用同一組型別，改欄位名編譯期就抓得到。分兩個方向：
 * - BackgroundMessage：content/popup -> background。
 * - ContentMessage：background -> content（存活 ping）。
 *
 * SYNC_TOKEN 的 token 刻意保持 unknown：格式錯誤時 background 回
 * success:false、前端走重試；守衛若先擋掉不回應，content 會收到
 * lastError 改提示重新整理，改變使用者看到的錯誤。格式驗證留在
 * handleAuthMessage。
 */

export interface HeartbeatMessage {
  type: "HEARTBEAT";
  channel: string;
  timestamp: string;
}

export interface SyncTokenMessage {
  type: "SYNC_TOKEN";
  token: unknown;
}

export interface LogoutMessage {
  type: "LOGOUT";
}

export interface GetStatusMessage {
  type: "GET_STATUS";
}

export type BackgroundMessage =
  HeartbeatMessage | SyncTokenMessage | LogoutMessage | GetStatusMessage;

export interface ContentPingMessage {
  type: "BMAD_CONTENT_PING";
}

export type ContentMessage = ContentPingMessage;

/** HEARTBEAT 的 ack 回應。 */
export interface AckResponse {
  success: true;
}

/** SYNC_TOKEN/LOGOUT 的處理結果（success:false 時前端走重試）。 */
export interface AuthSyncResponse {
  success: boolean;
  error?: string;
}

/** 後端回 200 但沒有記錄這段觀看的原因。 */
export type NotRecordedReason = "paused" | "channel-not-tracked";

/** GET_STATUS 回應（popup 顯示用）。 */
export interface StatusResponse {
  isAuthenticated: boolean;
  currentChannel: string | null;
  heartbeatCount: number;
  /** currentChannel 上次上傳未被記錄的原因；已記錄或尚未得知時不帶。 */
  notRecordedReason?: NotRecordedReason | undefined;
}

/** BMAD_CONTENT_PING 回應。 */
export interface ContentPingResponse {
  alive: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * background 收訊守衛：只驗 type 與 HEARTBEAT 必填欄位型別。
 * 畸形 HEARTBEAT 由呼叫端照回 ack 但不處理（不把非字串欄位餵進
 * handleHeartbeat）；SYNC_TOKEN 不驗 token 型別，理由見檔頭。
 */
export function isBackgroundMessage(value: unknown): value is BackgroundMessage {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "HEARTBEAT":
      return typeof value.channel === "string" && typeof value.timestamp === "string";
    case "SYNC_TOKEN":
    case "LOGOUT":
    case "GET_STATUS":
      return true;
    default:
      return false;
  }
}

export function isContentMessage(value: unknown): value is ContentMessage {
  return isRecord(value) && value.type === "BMAD_CONTENT_PING";
}
