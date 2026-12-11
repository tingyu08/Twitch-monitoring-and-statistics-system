import { RedisStore, type RedisReply } from "rate-limit-redis";
import { getRedisClient } from "./redis-client";

// Rate limiting 共用 store：有 Redis 時用 Redis（多實例一致），沒有時回傳
// undefined，讓 express-rate-limit 改用內建 MemoryStore。
export function createRateLimitStore(prefix: string): RedisStore | undefined {
  const redisClient = getRedisClient();
  if (!redisClient) {
    return undefined;
  }

  return new RedisStore({
    prefix,
    sendCommand: (...args: string[]) =>
      redisClient.call(args[0], ...args.slice(1)) as Promise<RedisReply>,
  });
}

// 第 1 輪審查 #7：apiLimiter 是掛在 "/api" 之下的（app.use("/api", apiLimiter)），
// 所以 skip 裡的 req.path 已經被剝掉 "/api" 前綴（例如 "/extension/heartbeat"、
// "/health"）。舊寫法 req.path.startsWith("/api/health") 永遠比對不到，是既有 bug。
// extension 路由（/extension、/sync）有自己專屬的 limiter，要跳過共用 limiter。
export function shouldSkipApiRateLimit(path: string): boolean {
  if (path === "/") {
    return true;
  }
  // 第 2 輪審查 L1：/health/detailed、/listeners、/distributed 已加 auth，
  // 不再無條件跳過限流；只有公開的 /health 與 /health/ping 跳過（deploy.sh
  // 每 5 秒 poll，429 會觸發假 rollback；uptime monitor 也打這裡）。
  if (path === "/health" || path === "/health/ping") {
    return true;
  }
  // 第 5 輪審查 AI-1：refresh 有專屬 viewer-session limiter；若再疊共用
  // apiLimiter，Vercel egress IP 共用額度仍會讓使用者被登出。
  if (path === "/auth/refresh") {
    return true;
  }
  // 以路徑段比對，避免 "/extensionx" 這類前綴相近的路徑被誤跳過。
  const skipPrefixes = ["/extension", "/sync"];
  return skipPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

// authLimiter 掛在 "/auth" 之下，req.path 已剝掉 "/auth" 前綴。
// exchange 有專屬 limiter（Vercel server-to-server 共用 egress IP，額度較寬），
// 必須從共用 authLimiter skip，否則兩個 limiter 疊加仍卡在 20 次。
export function shouldSkipAuthRateLimit(path: string): boolean {
  return path === "/twitch/exchange";
}
