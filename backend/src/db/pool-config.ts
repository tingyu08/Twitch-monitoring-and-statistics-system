/**
 * Prisma adapter-pg 連線池設定（第 6 輪審查 KR）。
 *
 * Prisma 7 driver adapter 直接把設定交給 pg.Pool，不認得舊引擎的
 * `connection_limit` / `pool_timeout` 連線字串參數；未設
 * connectionTimeoutMillis 時 pg-pool 取得連線無逾時，池滿時查詢
 * 無限期排隊、請求掛住堆積記憶體。這裡給出有界預設並允許 env 覆寫。
 *
 * env 防呆不可省：pg-pool 以 `if (!options.connectionTimeoutMillis)`
 * 判斷是否啟用逾時，NaN/0 會悄悄關掉逾時（回到無限排隊），負數會讓
 * setTimeout 約 1ms 觸發（每個請求立刻逾時）。非正整數一律回退預設。
 */
export interface PoolConfig {
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
}

export const POOL_DEFAULTS: PoolConfig = {
  max: 10,
  // RV：池逾時須短於交易 maxWait（6s），避免放棄交易後 BEGIN 污染連線
  connectionTimeoutMillis: 4000,
  // pg-pool 原本預設 10000；拉長到 30 秒減少閒置連線反覆重建
  idleTimeoutMillis: 30000,
};

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return parsed > 0 ? parsed : fallback;
}

export function resolvePoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  return {
    max: parsePositiveInt(env.DB_POOL_MAX, POOL_DEFAULTS.max),
    // SA：夾在 maxWait(6s) 以下，env 設大也不能關掉 RV 防護
    connectionTimeoutMillis: Math.min(
      parsePositiveInt(env.DB_POOL_TIMEOUT_MS, POOL_DEFAULTS.connectionTimeoutMillis),
      5000
    ),
    idleTimeoutMillis: POOL_DEFAULTS.idleTimeoutMillis,
  };
}
