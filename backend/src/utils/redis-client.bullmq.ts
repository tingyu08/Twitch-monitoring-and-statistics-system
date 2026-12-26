/**
 * redis-client BullMQ 連線選項（AEH 拆分）：只看 REDIS_URL 是否設定，
 * 不以 redisReady 為門檻（理由見函式內註解）。
 */
import type { RedisOptions } from "ioredis";
import { logger } from "./logger";
import { getRedisUrl } from "./redis-client.core";

export function getBullMQConnectionOptions(): RedisOptions | null {
  // 不能以 redisReady 為門檻。佇列 singleton 在模組載入
  // 時就選 adapter，而 initRedis 在 listen 後才跑，redisReady 當時必為
  // false，BullMQ 永遠選不到。改只看 REDIS_URL 是否設定，連線與重試
  // 交給 BullMQ/ioredis 自己處理。
  const redisUrl = getRedisUrl();
  if (!redisUrl) {
    return null;
  }

  try {
    const url = new URL(redisUrl);
    return {
      host: url.hostname,
      port: Number(url.port || 6379),
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      db: url.pathname && url.pathname !== "/" ? Number(url.pathname.slice(1)) || 0 : 0,
      // producer 連線不可無限排隊。maxRetriesPerRequest
      // null + offline queue 預設開啟時，Redis 斷線會讓 queue.add/
      // getJobCounts 永遠不 resolve，匯出請求與 cron 入列卡死。
      // Worker 端在 adapter 內覆寫回 null（BullMQ 阻塞命令需要）。
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      enableReadyCheck: true,
      ...(url.protocol === "rediss:" ? { tls: {} } : {}),
    };
  } catch {
    logger.warn("Redis", "Invalid REDIS_URL for BullMQ, fallback to memory queue");
    return null;
  }
}
