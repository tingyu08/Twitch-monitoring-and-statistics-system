import { RedisStore, type RedisReply } from "rate-limit-redis";
import type { IncrementResponse, Options, Store } from "express-rate-limit";
import { getRedisClient } from "./redis-client";
import { createThrottledWarn, type ThrottledWarn } from "./throttled-warn";

/**
 * 第 5 輪審查 AN：limiter 在模組 import 時建立，此時 Redis 尚未 init
 * （initRedis 在 listen 後才跑），舊寫法永遠拿到 undefined、全站其實都是
 * MemoryStore。改 lazy wrapper：第一次請求時 Redis 已就緒就切 RedisStore，
 * Redis 出錯時退回內建記憶體計數，避免 passOnStoreError=false 讓 Redis
 * 斷線變成全站 500。切換瞬間計數歸零可接受。
 */
class LazyRateLimitStore implements Store {
  private redisStore: RedisStore | null = null;
  private options: Options | null = null;
  private readonly memory = new Map<string, { totalHits: number; resetTime: Date }>();
  // 第 6 輪審查 DJ N2：Redis 故障期間每個請求都會失敗，WARN 節流成每分鐘一筆。
  private readonly warnRedisFailure: ThrottledWarn;

  // prefix 必須是 public：express-rate-limit 的 Store 介面宣告 prefix?: string，
  // 執行期 double-count 檢查靠它分辨不同 limiter（改 private 會 typecheck 失敗，
  // 改名會讓檢查誤報 ERR_ERL_DOUBLE_COUNT）。
  constructor(readonly prefix: string) {
    this.warnRedisFailure = createThrottledWarn(
      "RateLimit",
      `Redis store 失敗，退回記憶體計數 (${prefix})`
    );
    // 第 5 輪審查 AS：記憶體計數定期清過期項目，否則每個 IP/viewer
    // key 永久留在 Map 裡無限增長。
    const cleanup = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.memory) {
        if (entry.resetTime.getTime() <= now) this.memory.delete(key);
      }
    }, 60_000);
    cleanup.unref?.();
  }

  init(options: Options): void {
    this.options = options;
    if (this.redisStore) void this.initRedisStore(this.redisStore, options);
  }

  // XJ：rate-limit-redis init 回 Promise（載入 Lua script），舊寫法丟棄
  // 後 reject 只剩 unhandledRejection。失敗走既有節流 WARN；increment
  // 之後 await 已 reject 的 script SHA 會拋錯、退回記憶體計數（既有
  // fallback，不在此重建 store）。
  private async initRedisStore(store: RedisStore, options: Options): Promise<void> {
    try {
      await store.init(options);
    } catch (error) {
      this.warnRedisFailure(error);
    }
  }

  private getRedisStore(): RedisStore | null {
    // Redis 斷線期間直接走記憶體，不要每個請求先等 ioredis 離線佇列。
    const redisClient = getRedisClient();
    if (!redisClient) return null;
    if (this.redisStore) return this.redisStore;
    this.redisStore = new RedisStore({
      prefix: this.prefix,
      sendCommand: (...args: string[]) =>
        redisClient.call(args[0], ...args.slice(1)) as Promise<RedisReply>,
    });
    if (this.options) void this.initRedisStore(this.redisStore, this.options);
    return this.redisStore;
  }

  private memoryIncrement(key: string): IncrementResponse {
    const windowMs = this.options?.windowMs ?? 15 * 60 * 1000;
    const now = Date.now();
    const existing = this.memory.get(key);
    if (!existing || existing.resetTime.getTime() <= now) {
      const entry = { totalHits: 1, resetTime: new Date(now + windowMs) };
      this.memory.set(key, entry);
      return entry;
    }
    existing.totalHits += 1;
    return existing;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const redisStore = this.getRedisStore();
    if (redisStore) {
      try {
        return await redisStore.increment(key);
      } catch (error) {
        this.warnRedisFailure(error);
      }
    }
    return this.memoryIncrement(key);
  }

  async decrement(key: string): Promise<void> {
    const redisStore = this.getRedisStore();
    if (redisStore) {
      try {
        await redisStore.decrement(key);
        return;
      } catch {
        // 退回記憶體
      }
    }
    const existing = this.memory.get(key);
    if (existing && existing.totalHits > 0) existing.totalHits -= 1;
  }

  async resetKey(key: string): Promise<void> {
    const redisStore = this.getRedisStore();
    if (redisStore) {
      try {
        await redisStore.resetKey(key);
      } catch {
        // 退回記憶體
      }
    }
    this.memory.delete(key);
  }

  async resetAll(): Promise<void> {
    this.memory.clear();
  }
}

// XJ：回傳具體型別而非 Store 介面，呼叫端（websocket gateway）才看得到
// init 是同步 void，不必 void 一個介面上的 Promise<void> | void。
export function createRateLimitStore(prefix: string): LazyRateLimitStore {
  return new LazyRateLimitStore(prefix);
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
  if (path === "/auth/refresh" || path === "/auth/logout") {
    // SU：登出不可被共用額度擋下撤銷
    return true;
  }
  // 第 6 輪審查 CH N1：觀眾儀表板每 20 秒輪詢 /viewer/channels，單分頁就吃掉
  // 共用額度（100/15min）近半、兩分頁即 429；改由 viewer.routes.ts 的專屬 limiter 把關。
  if (path === "/viewer/channels") {
    return true;
  }
  // 以路徑段比對，避免 "/extensionx" 這類前綴相近的路徑被誤跳過。
  // EventSub webhook 由 Twitch 伺服器打來、已用 HMAC 驗簽；受 IP 限流
  // 會讓 verification 失敗、訂閱被撤銷（第 5 輪審查 AN）。
  const skipPrefixes = ["/extension", "/sync", "/eventsub"];
  return skipPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

// authLimiter 掛在 "/auth" 之下，req.path 已剝掉 "/auth" 前綴。
// exchange 有專屬 limiter（Vercel server-to-server 共用 egress IP，額度較寬），
// 必須從共用 authLimiter skip，否則兩個 limiter 疊加仍卡在 20 次。
export function shouldSkipAuthRateLimit(path: string): boolean {
  return path === "/twitch/exchange";
}
