/**
 * Heartbeat ingest 常數（ADX 拆分自 heartbeat-ingest.service）。
 * 模組頂層 readEnv 讀取，時機與拆分前相同（不可改延遲讀取，
 * env-example-coverage 以 regex 掃 readEnv 字面寫法）。
 */

import { readEnv } from "../../config/env-schema";
import { HEARTBEAT_RETRY_WINDOW_MS as CONTRACT_RETRY_WINDOW_MS } from "../../types/heartbeat-contract";

export const HEARTBEAT_FLUSH_INTERVAL_MS = readEnv("HEARTBEAT_FLUSH_INTERVAL_MS");
export const HEARTBEAT_FLUSH_BATCH_SIZE = readEnv("HEARTBEAT_FLUSH_BATCH_SIZE");
export const HEARTBEAT_DEDUP_TTL_MS = readEnv("HEARTBEAT_DEDUP_TTL_MS");
export const HEARTBEAT_DEDUP_MAX_CACHE_SIZE = readEnv("HEARTBEAT_DEDUP_MAX_CACHE_SIZE");
export const HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS = readEnv("HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS");
// 伺服器端心跳驗證常數
// - FUTURE_SLACK_MS：容許客戶端與伺服器時鐘誤差（duration 是心跳數推估，換頻道立即
//   提交可超前約 28 秒、雙分頁心跳加倍可超前 60 秒；超出的部分裁剪而非拒絕）。
// - RETRY_WINDOW_MS：區段起點最舊可接受時間。pending session 可能因 401/無 token
//   隔夜甚至隔數天才重試（等使用者回 dashboard 重新同步 token），24h 是折衷。
// - DAILY_VIEWER_CAP_SECONDS：每 viewer 每日觀看總量上限。區間聯集已把單頻道每日
//   總和 bound 在 86400 上下，真正的漏洞是跨頻道偽造（extension 只有單一
//   currentSession，合法輸出不會同時累積多個頻道），所以上限放在 viewer 維度。
// - BUFFER_MAX_SIZE：buffer 上限；滿時回 503 背壓（extension 對 5xx 會重試進
//   pending），絕不靜默丟棄已回 200 的資料。
export const HEARTBEAT_FUTURE_SLACK_MS = 60 * 1000;
// 時鐘誤差校正門檻。|skew| 低於門檻不校正（skew 含網路
// 延遲，無條件校正會讓相鄰區段毫秒級錯位、時鐘正常者零行為變化才對）；
// 超過 24h 視同沒送（雙系統 RTC 解讀差 8 小時在可校正範圍內）。
export const HEARTBEAT_SKEW_CORRECT_THRESHOLD_MS = 10 * 1000;
export const HEARTBEAT_SKEW_MAX_MS = 24 * 60 * 60 * 1000;
// AER（#62）：24h 視窗以契約常數為準，與 extension pending 淘汰一致。
export const HEARTBEAT_RETRY_WINDOW_MS = CONTRACT_RETRY_WINDOW_MS;
export const HEARTBEAT_DAILY_VIEWER_CAP_SECONDS = readEnv("HEARTBEAT_DAILY_VIEWER_CAP_SECONDS");
export const HEARTBEAT_BUFFER_MAX_SIZE = readEnv("HEARTBEAT_BUFFER_MAX_SIZE");
// 連續失敗這麼多次後，二分拆批重試以隔離毒丸（見 attemptFlushWithBisect）。
export const HEARTBEAT_FLUSH_POISON_BISECT_AFTER = 5;
// advisory lock 見 utils/viewer-write-lock（KT 起與訊息 flush、lifetime
// 完整重算共用同一把 per-viewer 鎖）。
