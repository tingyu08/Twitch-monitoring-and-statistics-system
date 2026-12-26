/**
 * AEG 拆分：stream-status 常數與模組載入時求值的設定（原 stream-status.job.ts）。
 * 求值時序與拆分前相同：facade import 本檔時讀 env / authority。
 */

import { getSessionWriteAuthority } from "../config/session-write-authority";
import { readEnv } from "../config/env-schema";

// 每 5 分鐘執行（預設第 20 秒觸發，另加 CRON_JITTER 抖動）
export const STREAM_STATUS_CRON = process.env.STREAM_STATUS_CRON || "20 */5 * * * *";
export const CRON_JITTER_MAX_MS = readEnv("STREAM_STATUS_CRON_JITTER_MAX_MS");
export const JOB_CIRCUIT_BREAKER_NAME = "stream-status";

// Twitch API 單次查詢最大頻道數
export const MAX_CHANNELS_PER_BATCH = 100;
export const ACTIVE_SESSION_QUERY_CHUNK = 500;
// startedAt 差在此範圍內視為同一場直播（容忍各來源時間誤差）
export const SAME_STREAM_STARTED_AT_TOLERANCE_MS = 60 * 1000;

// 超時時間（毫秒）- 優化：增加到 4 分鐘以處理大量頻道（286+）
export const JOB_TIMEOUT_MS = 4 * 60 * 1000; // 4 分鐘
// YL：任一 await 永不返回時 isRunning 永久卡住、後續 cron 靜默回
// 全 0。唯讀查詢另加 withTimeout 讓該輪自己結束；寫入不可 race
// （guard 內提早釋放或 guard 外舊資料後執行），卡住時由看門狗在
// 逾時後 30 秒記 failure 讓 health 看得見，但不強制釋放
// isRunning——write guard 串行下新輪第一次寫入照樣卡，且舊輪復活
// 可能結束新輪場次/stopListening/覆寫 job-status。
// YZ（YU 後）：等鎖寫入不再永久卡——lock_timeout 預設 20 秒
// （DB_LOCK_TIMEOUT_MS）讓 DB 以 55P03 回錯、guard 釋放，本 job
// 寫入無重試，單次取鎖約 20 秒（lock_timeout 每次取鎖分開計時，
// 多列語句逐列等鎖可累加；同輪 worker 共用 stream-session guard
// 串行、shared/eventsub 模式 EventSub 持同 guard 跑重試、
// JOB_WRITE_GUARD_MODE=global 等其他 job，等 guard 的時間另計，
// 可超過看門狗 30 秒餘裕）。語句執行中卡死由主池 statement_timeout
// （ADP，預設 60 秒，見 pool-config）以 57014 回錯、guard 釋放。
// 需人工處理的範圍縮小為：非 DB await 永不返回、DB 逾時未生效
// （env 設 0 且 role 無預設，或 PgBouncer 忽略 startup 參數）。
// YR：逾時旗標另在 fetchStreamStatuses 批次間與重試前檢查，補抓
// 截斷時整輪直接結算（見 doExecute），不再逐頻道空轉。
export const JOB_STUCK_MS = JOB_TIMEOUT_MS + 30 * 1000;

const SESSION_WRITE_AUTHORITY = getSessionWriteAuthority();
export const STREAM_STATUS_WRITES_SESSION = SESSION_WRITE_AUTHORITY !== "eventsub";
export const STREAM_TRANSITION_GRACE_MS = readEnv("STREAM_TRANSITION_GRACE_MS"); // 同 update-live-status
export const RECENT_CHANNEL_STATUS_MAX_AGE_MS = readEnv(
  "STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS"
);
