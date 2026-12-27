import { readEnv } from "../config/env-schema";

// Optimization: 只在必要時更新 lastLiveCheckAt，減少 80% 資料庫寫入
export const LAST_CHECK_UPDATE_INTERVAL_MS = 5 * 60 * 1000; // 5 分鐘

// 每分鐘第 30 秒執行（不是每 30 秒）。
// 目的：錯開多數整分鐘觸發的 job，降低同秒 DB/Twitch API 峰值競爭。
export const UPDATE_LIVE_STATUS_CRON = readEnv("UPDATE_LIVE_STATUS_CRON") ?? "30 * * * * *";
export const CRON_JITTER_MAX_MS = readEnv("UPDATE_LIVE_STATUS_CRON_JITTER_MAX_MS");
export const JOB_CIRCUIT_BREAKER_NAME = "update-live-status";

// 本 job 每分鐘觸發、沒有整輪逾時旗標，任一 await 永不返回時
// isRunning 永久卡住、後續 cron 靜默略過。比照 stream-status
// 定案：唯讀 await（warmupConnection、groupBy、findMany 分頁）加
// withTimeout 讓該輪自己結束；寫入不可 race（write guard 串行下
// 新輪第一次寫入照樣卡、舊輪復活可能以舊快照寫入並推播），卡住
// 由看門狗記 JOB_STUCK failure 讓 health 看得見，但不強制釋放
// isRunning。150 秒約 2.5 個 cron 週期：正常輪應在
// 1 分鐘內完成，Helix 全失敗（每批 15 秒）的大輪次可能合法超過，
// 慢輪結束的 recordJobRun 會覆寫看門狗紀錄（processedCount=0
// 不記錄的路徑除外）。UPDATE_LIVE_STATUS_CRON 調慢時須一併放大。
// 等鎖不再永久卡，但也不是 20 秒就結束——
// lock_timeout 預設 20 秒（DB_LOCK_TIMEOUT_MS，每次取鎖分開計時、
// 多列語句可累加）以 55P03 回錯，55P03 是 transient，guard 內
// retryDatabaseOperation 共 4 次嘗試，每個寫入子批約 84 秒才放棄
// 並續跑下一批；整表被鎖時一個 API 批（≤100 頻道，整批
// 一句 UPDATE、基礎設施錯誤不二分）約 84 秒，看門狗仍會觸發，
// 但鎖不釋放也會自行結束、不需重啟。
// 唯讀等鎖同理：55P03 先於 30 秒 withTimeout 回來並重試，約 84 秒。
// 語句執行中卡死由主池 statement_timeout 預設
// 60 秒封頂以 57014 回錯（本 job 即時 job 走主池，見 pool-config；
// 57014 不立即重試，每寫入子批至多約 60 秒，但一個 API 批多次
// 寫入累加仍可超過 150 秒看門狗）。需人工處理的範圍縮小為：
// 非 DB await 永不返回、DB 逾時未生效（env 設 0 且 role 無預設，
// 或 PgBouncer 忽略 startup 參數）、網路停滯（server 端逾時救
// 不了半開連線）。
// 殘餘：withTimeout 不取消底層查詢；等鎖者被 DB 回錯後釋放連線，
// 執行中卡死者占連線至 statement_timeout 封頂（本 job 每分鐘
// 至多多占一條，/api/health、keep-alive 等其他放棄查詢者也會
// 占；網路停滯不受封頂），池滿後取得連線逾時（4 秒）同樣會
// 被重試放大。
export const JOB_STUCK_MS = 150 * 1000;

// 離線頻道慢速輪詢的分組數下限與上限：已檢查過的離線頻道依
// twitchChannelId 分組，每輪只查一組；組數為離線頻道數 /
// TARGET_SLOW_CHANNELS_PER_CYCLE 進位後夾在兩者之間。
// 直播中與從未檢查過的頻道每輪都查。
export const SLOW_POLL_GROUPS = 5;
export const MAX_SLOW_POLL_GROUPS = 12;
export const TARGET_SLOW_CHANNELS_PER_CYCLE = 250;
export const MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE = 300;
export const BASE_API_BATCH_SIZE = 100;
export const CHANNEL_QUERY_BATCH_SIZE = 500;
export const CHANNEL_UPDATE_MIN_INTERVAL_MS = readEnv("CHANNEL_UPDATE_MIN_INTERVAL_MS");
// STREAM_ONLINE/OFFLINE_DEBOUNCE_MS 與 shouldEmit* 已搬到
// utils/stream-transition-tracker，EventSub 推播前也走同一套防抖。
// Helix 與 EventSub 的寬限期。Helix /streams 有數十秒到數分鐘延遲：
// - 剛開台（currentStreamStartedAt 距今未滿此窗口）時 Helix 說下播 → 視為 Helix 尚未收錄，先不下播；
// - EventSub 剛下播（窗口內）時 Helix 仍回傳同一場（startedAt 不晚於下播時間）→ 視為過時資料，不開台。
// stream.online/offline 防抖記錄改放 utils/stream-transition-tracker，與 EventSub 推播共用。
export const STREAM_TRANSITION_GRACE_MS = readEnv("STREAM_TRANSITION_GRACE_MS"); // 預設 3 分鐘
