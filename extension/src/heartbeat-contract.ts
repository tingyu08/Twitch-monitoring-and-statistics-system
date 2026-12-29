/**
 * extension ↔ backend 心跳協定型別契約。
 *
 * 本檔在 backend/src/types/heartbeat-contract.ts 與
 * extension/src/heartbeat-contract.ts 各有一份，內容必須逐字相同
 * （repo 無 shared package，跨包 import 會牽動 backend rootDir、
 * Dockerfile 與部署偵測）；backend 的
 * heartbeat-contract.test.ts 以全文比對鎖定，改一邊必須同步另一邊，
 * 並同步 docs/technical/api/openapi.yaml（同測試比對欄位名/必填）。
 *
 * 狀態碼語意（extension 依此決定 pending 去留，改動即改資料遺失行為）：
 * - 200：已接受/忽略（paused、stale、deduped、未追蹤頻道），刪 pending。
 * - 401/403：token 失效，保留 pending 等重新同步，不消耗重試次數。
 * - 429：限流，保留 pending，不消耗重試次數。
 * - 404/408/5xx/網路錯誤：暫時失敗，保留 pending 重試。
 * - 其餘 4xx（含 400）：永久失敗，刪 pending。新增必填欄位會讓舊版
 *   extension 收到 400 並永久丟資料——新欄位一律 optional 先行。
 * 保留的 pending 只受重試視窗與筆數上限淘汰，沒有重試次數上限。
 */

/** POST 心跳路徑（app.ts 掛載 + routes 組成，app-mount 測試以此打真實 app）。 */
export const HEARTBEAT_PATH = "/api/extension/heartbeat";

/**
 * pending/重試最長保留視窗：extension 超過即淘汰 pending，後端超過
 * 即拒收（stale）且 WAL 復原丟棄，兩邊必須一致。
 */
export const HEARTBEAT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface HeartbeatRequestPayload {
  /** Twitch login（英數底線、最長 25），extension 送小寫。 */
  channelName: string;
  /** 區段起點 ISO 8601（extension 送 toISOString()）。 */
  timestamp: string;
  /** 觀看秒數（正整數，上限見後端 MAX_HEARTBEAT_DURATION_SECONDS）。 */
  duration: number;
  /** 送出當下的客戶端時間，後端據此校正時鐘誤差；舊版不帶。 */
  sentAt?: string;
}

/**
 * 200 回應四種形狀。pending 去留只看狀態碼；paused 與未收錄頻道的
 * message 另供 extension popup 標示未記錄，改字串須兩邊同步。
 * paused 涵蓋暫停收集、未同意與關閉每日觀看時數三種停收原因，
 * 新增原因時 popup 文案必須一併列出。
 */
export type HeartbeatSuccessResponse =
  | { success: true }
  | { success: true; ignored: "paused" | "stale" }
  | { success: true; deduped: true }
  | { success: true; message: "Channel not tracked" };
