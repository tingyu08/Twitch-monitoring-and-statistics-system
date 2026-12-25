/**
 * Prisma adapter-pg 連線池設定（第 6 輪審查 KR、YU）。
 *
 * Prisma 7 driver adapter 直接把設定交給 pg.Pool，不認得舊引擎的
 * `connection_limit` / `pool_timeout` 連線字串參數；未設
 * connectionTimeoutMillis 時 pg-pool 取得連線無逾時，池滿時查詢
 * 無限期排隊、請求掛住堆積記憶體。這裡給出有界預設並允許 env 覆寫。
 *
 * env 防呆不可省：pg-pool 以 `if (!options.connectionTimeoutMillis)`
 * 判斷是否啟用逾時，NaN/0 會悄悄關掉逾時（回到無限排隊），負數會讓
 * setTimeout 約 1ms 觸發（每個請求立刻逾時）。非正整數一律回退預設。
 *
 * YU（YL 殘餘）：guard 內 DB 寫入永不返回時 isRunning 卡住需人工
 * 重啟。卡住的主因是等鎖（持鎖者是孤兒 session／人工交易／DDL），
 * 不是語句執行本身，故設 lock_timeout + idle_in_transaction_session_
 * timeout，刻意不設 statement_timeout / query_timeout：
 * - lock_timeout 20s：大於互動交易 timeout 上限 15s（等待正常交易
 *   不誤殺；Prisma 交易逾時只排 ROLLBACK、不取消執行中語句，持鎖
 *   上限不是嚴格 15s，20s 是取捨不是保證），小於唯讀查詢
 *   withTimeout 30s，讓 DB 先回帶 SQLSTATE 55P03 的錯誤釋放連線。
 *   逾時後該輪寫入失敗、下輪重試，不再無限卡 guard。
 * - idle_in_transaction_session_timeout 60s：大於交易 timeout 上限，
 *   合法互動交易先被 Prisma 逾時、輪不到它；只清 app 自己連線的
 *   孤兒閒置交易（client 消失／ROLLBACK 沒送達），清不掉人工 psql
 *   的閒置交易（那要靠 role 預設，見下）。
 * - statement_timeout 不設：非交易單句（全頻道排名 UPDATE、全表
 *   GROUP BY 對帳、彙總 INSERT...SELECT）合法耗時無量測，擅自定值
 *   可能殺合法長查詢；query_timeout 是 client 端放棄、server 語句
 *   可能繼續且連線狀態不明，更差。要啟用 statement_timeout 先量測：
 *   pg_stat_statements 或 log_min_duration_statement 至少 14 天
 *   （涵蓋全量 lifetime、凌晨清理、停機補跑），取
 *   max(300s, 實測最大值 × 3)，並同時處理 57014 的重試分類
 *   （db-errors 目前刻意不把 57014 當 transient：逾時多為確定性、
 *   pg_cancel_backend 也是 57014，重試會把剛砍掉的語句再跑）。
 *   現有慢查詢 log 量不到：raw SQL 全記成 Raw.$executeRaw、卡住的
 *   語句不會留紀錄。
 * - 兩者 env 設 0 = app 不送 startup 參數、沿用 role/DB 預設（pg
 *   對 falsy 值不送），不是保證停用。經 PgBouncer transaction
 *   pooling 時不認得的 startup 參數可能被拒連線或靜默忽略，屆時
 *   設 0 改用 ALTER ROLE 預設；但 migration 預設共用 DATABASE_URL，
 *   role 預設會一併限制 migration 的長 DDL，套用前先分帳號。
 * - keepAlive：pg 預設不開 socket keepalive，連線半開（NAT／防火牆
 *   靜默丟棄）時 server 端 timeout 救不了 client；開啟後 10s 起探測，
 *   不誤殺長查詢。
 */
import { readEnv } from "../config/env-schema";
export interface PoolConfig {
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  lock_timeout: number;
  idle_in_transaction_session_timeout: number;
  keepAlive: boolean;
  keepAliveInitialDelayMillis: number;
}

export const POOL_DEFAULTS: PoolConfig = {
  max: 10,
  // RV：池逾時須短於交易 maxWait（6s），避免放棄交易後 BEGIN 污染連線
  connectionTimeoutMillis: 4000,
  // pg-pool 原本預設 10000；拉長到 30 秒減少閒置連線反覆重建
  idleTimeoutMillis: 30000,
  // YU：見檔頭。0 = 不送參數沿用 role/DB 預設
  lock_timeout: 20000,
  idle_in_transaction_session_timeout: 60000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
};

export function resolvePoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  return {
    // WM：正整數驗證與寬鬆退預設在 env-schema，source 沿用注入的 env。
    max: readEnv("DB_POOL_MAX", env),
    // SA：夾在 maxWait(6s) 以下，env 設大也不能關掉 RV 防護
    connectionTimeoutMillis: Math.min(readEnv("DB_POOL_TIMEOUT_MS", env), 5000),
    idleTimeoutMillis: POOL_DEFAULTS.idleTimeoutMillis,
    // YU：上下限與寬鬆退預設在 env-schema（0 合法＝不送參數）
    lock_timeout: readEnv("DB_LOCK_TIMEOUT_MS", env),
    idle_in_transaction_session_timeout: readEnv("DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", env),
    keepAlive: POOL_DEFAULTS.keepAlive,
    keepAliveInitialDelayMillis: POOL_DEFAULTS.keepAliveInitialDelayMillis,
  };
}
