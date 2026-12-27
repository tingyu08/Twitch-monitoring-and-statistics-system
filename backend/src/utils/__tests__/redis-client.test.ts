/**
 * redis-client.ts 單元測試
 *
 * 因為 Redis 不在測試環境中，所以 mock ioredis
 * 並測試 circuit breaker 邏輯與所有 helper 函數
 */

jest.mock("../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { z } from "zod";

import { fake } from "../../../test-helpers/private-access";

// Create a full mock for ioredis Redis class
interface MockRedisInstance {
  on: jest.Mock;
  connect: jest.Mock;
  get: jest.Mock;
  set: jest.Mock;
  del: jest.Mock;
  scan: jest.Mock;
  sadd: jest.Mock;
  smembers: jest.Mock;
  srem?: jest.Mock;
  zrange: jest.Mock;
  zrem?: jest.Mock;
  eval: jest.Mock;
  incr: jest.Mock;
  incrby: jest.Mock;
  pipeline?: jest.Mock;
  status?: string;
}

const mockRedisInstance: MockRedisInstance = {
  on: jest.fn().mockReturnThis(),
  connect: jest.fn().mockResolvedValue(undefined),
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  scan: jest.fn(),
  sadd: jest.fn(),
  smembers: jest.fn(),
  zrange: jest.fn(),
  eval: jest.fn(),
  incr: jest.fn(),
  incrby: jest.fn(),
};

const MockRedis = jest.fn().mockImplementation(() => mockRedisInstance);
jest.mock("ioredis", () => ({
  __esModule: true,
  default: MockRedis,
}));

describe("redis-client – no REDIS_URL (graceful fallback)", () => {
  let rc: typeof import("../redis-client");

  beforeEach(async () => {
    jest.resetModules();
    delete process.env.REDIS_URL;
    delete process.env.REDIS_URI;
    delete process.env.REDIS_CONNECTION_STRING;
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    jest.mock("ioredis", () => ({ __esModule: true, default: MockRedis }));
    rc = await import("../redis-client");
  });

  it("isRedisEnabled returns false without URL", () => {
    expect(rc.isRedisEnabled()).toBe(false);
  });

  it("isRedisReady returns false initially", () => {
    expect(rc.isRedisReady()).toBe(false);
  });

  it("getRedisClient returns null when not ready", () => {
    expect(rc.getRedisClient()).toBeNull();
  });

  it("initRedis returns false without URL", async () => {
    const result = await rc.initRedis();
    expect(result).toBe(false);
  });

  it("getRedisCircuitBreakerStats reports disabled state", () => {
    const stats = rc.getRedisCircuitBreakerStats();
    expect(stats.enabled).toBe(false);
    expect(stats.open).toBe(false);
    expect(stats.state).toBe("closed");
  });

  // All operations gracefully return null/0/[] when no Redis
  it("redisGetJsonRaw returns null", async () => {
    expect(await rc.redisGetJsonRaw("key", z.unknown())).toBeNull();
  });

  it("redisSetJson is a no-op", async () => {
    await expect(rc.redisSetJson("key", { a: 1 }, 60)).resolves.toBeUndefined();
  });

  it("redisDeleteKey is a no-op", async () => {
    await expect(rc.redisDeleteKey("key")).resolves.toBeUndefined();
  });

  it("redisDeleteKeys returns 0", async () => {
    expect(await rc.redisDeleteKeys(["k1", "k2"])).toBe(0);
  });

  it("redisDeleteKeys returns 0 for empty array", async () => {
    expect(await rc.redisDeleteKeys([])).toBe(0);
  });

  it("redisDeleteByPrefix returns 0", async () => {
    expect(await rc.redisDeleteByPrefix("prefix")).toBe(0);
  });

  it("redisTagAddKeys is a no-op for empty keys", async () => {
    await expect(rc.redisTagAddKeys("tag", [], 60)).resolves.toBeUndefined();
  });

  it("redisTagAddKeys is a no-op when no client", async () => {
    await expect(rc.redisTagAddKeys("tag", ["k1"], 60)).resolves.toBeUndefined();
  });

  it("redisTagGetKeys returns []", async () => {
    expect(await rc.redisTagGetKeys("tag")).toEqual([]);
  });

  it("redisTagDelete is a no-op", async () => {
    await expect(rc.redisTagDelete("tag")).resolves.toBeUndefined();
  });

  it("redisAcquireLock returns false", async () => {
    expect(await rc.redisAcquireLock("key", "token", 1000)).toEqual({
      state: "unavailable",
      lockKey: null,
    });
  });

  it("redisReleaseLock is a no-op", async () => {
    await expect(rc.redisReleaseLock("key", "token")).resolves.toBeUndefined();
  });

  it("getBullMQConnectionOptions returns null when REDIS_URL unset", () => {
    expect(rc.getBullMQConnectionOptions()).toBeNull();
  });
});

describe("redis-client – with REDIS_URL (successful connection)", () => {
  let rc: typeof import("../redis-client");
  const currentClient = (): MockRedisInstance =>
    fake<MockRedisInstance>(rc.getRedisClient() ?? undefined);

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";

    const freshMockInstance = {
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(JSON.stringify({ data: "test" })),
      set: jest.fn().mockResolvedValue("OK"),
      del: jest.fn().mockResolvedValue(1),
      scan: jest.fn().mockResolvedValue(["0", []]),
      sadd: jest.fn().mockResolvedValue(1),
      smembers: jest.fn().mockResolvedValue(["bmad:cache:k1"]),
      zrange: jest.fn().mockResolvedValue(["bmad:cache:k1", "bmad:cache:k2"]),
      eval: jest.fn().mockResolvedValue(1),
      incr: jest.fn().mockResolvedValue(7),
      incrby: jest.fn().mockResolvedValue(8),
      zrem: jest.fn().mockResolvedValue(1),
      srem: jest.fn().mockResolvedValue(1),
    };

    const mockFreshMockRedis = jest.fn().mockImplementation(() => freshMockInstance);

    jest.mock("ioredis", () => ({ __esModule: true, default: mockFreshMockRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    rc = await import("../redis-client");
    await rc.initRedis();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("isRedisReady returns true after initRedis", () => {
    expect(rc.isRedisReady()).toBe(true);
  });

  it("isRedisEnabled returns true", () => {
    expect(rc.isRedisEnabled()).toBe(true);
  });

  it("getRedisClient returns the client", () => {
    expect(rc.getRedisClient()).not.toBeNull();
  });

  it("initRedis is idempotent", async () => {
    const result = await rc.initRedis();
    expect(result).toBe(true);
  });

  it("getBullMQConnectionOptions returns parsed options", () => {
    const opts = rc.getBullMQConnectionOptions();
    expect(opts).not.toBeNull();
    expect(opts?.host).toBe("localhost");
    expect(opts?.port).toBe(6379);
  });

  it("redisGetJsonRaw returns parsed value", async () => {
    const result = await rc.redisGetJsonRaw("mykey", z.object({ data: z.string() }));
    expect(result).toEqual({ data: "test" });
  });

  it("redisGetJsonRaw returns null for missing key", async () => {
    const client = currentClient();
    client.get.mockResolvedValueOnce(null);
    const result = await rc.redisGetJsonRaw("missing", z.unknown());
    expect(result).toBeNull();
  });

  it("redisGetJsonRaw 形狀不符視為 miss 並計數，不觸發熔斷", async () => {
    const client = currentClient();
    client.get.mockResolvedValueOnce(JSON.stringify({ data: 123 }));
    const before = rc.getRedisCacheParseFailureCount();
    const result = await rc.redisGetJsonRaw("badshape", z.object({ data: z.string() }));
    expect(result).toBeNull();
    expect(rc.getRedisCacheParseFailureCount()).toBe(before + 1);
    expect(rc.isRedisReady()).toBe(true);
  });

  it("redisSetJson succeeds", async () => {
    await expect(rc.redisSetJson("k", { v: 1 }, 30)).resolves.toBeUndefined();
  });

  it("redisDeleteKey succeeds", async () => {
    await expect(rc.redisDeleteKey("k")).resolves.toBeUndefined();
  });

  it("redisDeleteKeys with multiple keys", async () => {
    const client = currentClient();
    client.del.mockResolvedValueOnce(2);
    const count = await rc.redisDeleteKeys(["k1", "k2"]);
    expect(count).toBe(2);
  });

  // tag 索引改為有 TTL 的 ZSET，寫入時清掉過期成員
  it("redisTagAddKeys adds to a TTL-bounded zset via one Lua script", async () => {
    const client = currentClient();
    await expect(rc.redisTagAddKeys("tag1", ["key1"], 180)).resolves.toBeUndefined();

    expect(client.sadd).not.toHaveBeenCalled();
    expect(client.eval).toHaveBeenCalledTimes(1);
    const [script, numKeys, zsetKey, legacyKey, ttlMs, legacyTtl, ...members] =
      client.eval.mock.calls[0];
    expect(numKeys).toBe(2);
    expect(zsetKey).toBe("bmad:cache-tagz:g7:tag1");
    expect(legacyKey).toBe("bmad:cache-tag:tag1");
    expect(ttlMs).toBe(180_000);
    expect(legacyTtl).toBe(24 * 60 * 60);
    expect(members).toEqual(["bmad:cache:g7:key1"]);
    // 成員 score = 到期時間；寫入時修剪過期成員；TTL 只往後延，不會早於成員過期
    expect(script).toContain("ZADD");
    expect(script).toContain("ZREMRANGEBYSCORE");
    expect(script).toMatch(/PTTL[\s\S]*< ttl[\s\S]*PEXPIRE/);
    // 舊版永久 SET 只在沒有 TTL 時補一次
    expect(script).toContain("redis.call('TTL', KEYS[2]) == -1");
  });

  it("redisTagAddKeys clamps non-positive / invalid TTL to 1 second", async () => {
    const client = currentClient();
    await rc.redisTagAddKeys("tag1", ["key1"], 0);
    await rc.redisTagAddKeys("tag1", ["key1"], Number.NaN);
    expect(client.eval.mock.calls[0][4]).toBe(1000);
    expect(client.eval.mock.calls[1][4]).toBe(1000);
  });

  // pipeline 單指令失敗（results[i][0]）必須回 null，
  // 不能當 version 0 放行
  it("redisGetTagVersions returns null when a pipeline command fails (OH)", async () => {
    const client = currentClient();
    client.pipeline = jest.fn(() => ({
      get: jest.fn().mockReturnThis(),
      zcount: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([[new Error("command timeout"), undefined]]),
    }));
    await expect(rc.redisGetTagVersions(["viewer:v1"])).resolves.toBeNull();
    client.pipeline = jest.fn(() => ({
      get: jest.fn().mockReturnThis(),
      zcount: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([
        [null, "3"],
        [null, 0],
        [null, 0],
        [null, 0],
      ]),
    }));
    await expect(rc.redisGetTagVersions(["viewer:v1", "viewer:v2"])).resolves.toEqual([3, 0]);
  });

  // tag 失效進行中（計數 >0）時 version 回 null fail-closed
  it("redisGetTagVersions returns null while invalidation in progress (PF)", async () => {
    const client = currentClient();
    client.pipeline = jest.fn(() => ({
      get: jest.fn().mockReturnThis(),
      zcount: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([
        [null, "4"],
        [null, 1],
      ]),
    }));
    await expect(rc.redisGetTagVersions(["viewer:v1"])).resolves.toBeNull();
  });

  // redisSetJsonForFill 本體測試（行為：寫回失敗
  // 不切世代）。eval 回 1=true、0=false；eval 拒絕回 false 且世代不變。
  it("redisSetJsonForFill passes version-checked Lua args and maps result (OI)", async () => {
    const client = currentClient();
    client.eval.mockResolvedValueOnce(1);
    await expect(
      rc.redisSetJsonForFill("fill-key", { v: 1 }, 60, ["viewer:v1"], [3])
    ).resolves.toBe("written");
    const call = client.eval.mock.calls[client.eval.mock.calls.length - 1];
    expect(call[1]).toBe(5); // 1 + 4n keys（含失效進行中計數）
    expect(call[2]).toContain("fill-key");
    expect(call.slice(3, 7)).toEqual([
      "bmad:cache-tagz:g7:viewer:v1",
      "bmad:cache-tag:viewer:v1",
      "bmad:cache-tag-ver:viewer:v1",
      "bmad:cache-tag-inval:viewer:v1",
    ]);
    expect(call.slice(7)).toEqual([60_000, 24 * 60 * 60, JSON.stringify({ v: 1 }), 60, 1, 3]);

    client.eval.mockResolvedValueOnce(0);
    await expect(
      rc.redisSetJsonForFill("fill-key", { v: 1 }, 60, ["viewer:v1"], [3])
    ).resolves.toBe("conflict");
  });

  it("redisSetJsonForFill failure does not bump cache generation (OE/OI)", async () => {
    const client = currentClient();
    client.eval.mockRejectedValueOnce(new Error("write timeout"));
    await expect(
      rc.redisSetJsonForFill("fill-key", { v: 1 }, 60, ["viewer:v1"], [0])
    ).resolves.toBe("error");
    // 世代未切：之後 tag 寫入仍在 g7（先前會 bump 到 g8 清全叢集 L1）
    client.eval.mockResolvedValue(1);
    await rc.redisTagAddKeys("viewer:v1", ["fill-key"], 60);
    expect(client.eval.mock.calls[client.eval.mock.calls.length - 1][2]).toBe(
      "bmad:cache-tagz:g7:viewer:v1"
    );
  });

  it("redisTagGetKeys returns stripped keys from zset and legacy set (deduped)", async () => {
    const client = currentClient();
    const keys = await rc.redisTagGetKeys("tag1");
    expect(client.zrange).toHaveBeenCalledWith("bmad:cache-tagz:g7:tag1", 0, -1);
    expect(client.smembers).toHaveBeenCalledWith("bmad:cache-tag:tag1");
    expect(keys.sort()).toEqual(["k1", "k2"]);
  });

  it("redisTagDelete deletes both zset and legacy set keys", async () => {
    const client = currentClient();
    await expect(rc.redisTagDelete("tag1")).resolves.toBeUndefined();
    expect(client.del).toHaveBeenCalledWith("bmad:cache-tagz:g7:tag1", "bmad:cache-tag:tag1");
  });

  // members 路徑只 ZREM/SREM 快照成員，不 DEL 整組
  it("redisTagDelete with members removes only those members (HG)", async () => {
    const client = currentClient();
    await expect(rc.redisTagDelete("tag1", ["k1", "k2"])).resolves.toBeUndefined();
    expect(client.zrem).toHaveBeenCalledWith(
      "bmad:cache-tagz:g7:tag1",
      "bmad:cache:g7:k1",
      "bmad:cache:g7:k2"
    );
    expect(client.srem).toHaveBeenCalledWith(
      "bmad:cache-tag:tag1",
      "bmad:cache:g7:k1",
      "bmad:cache:g7:k2"
    );
    expect(client.del).not.toHaveBeenCalled();
  });

  it("redisTagDelete with empty members is a no-op (HG)", async () => {
    const client = currentClient();
    await expect(rc.redisTagDelete("tag1", [])).resolves.toBeUndefined();
    expect(client.zrem).not.toHaveBeenCalled();
    expect(client.srem).not.toHaveBeenCalled();
    expect(client.del).not.toHaveBeenCalled();
  });

  it("redisAcquireLock returns acquired on OK", async () => {
    const client = currentClient();
    client.set.mockResolvedValueOnce("OK");
    const result = await rc.redisAcquireLock("lock-key", "tok", 5000);
    // 回傳實際 lockKey，解鎖用同一字串
    expect(result.state).toBe("acquired");
    expect(result.lockKey).toContain("lock:g");
    expect(result.lockKey).toContain("lock-key");
  });

  it("redisAcquireLock returns held on null (already locked)", async () => {
    const client = currentClient();
    client.set.mockResolvedValueOnce(null);
    const result = await rc.redisAcquireLock("lock-key", "tok", 5000);
    expect(result).toEqual({ state: "held", lockKey: null });
  });

  it("redisReleaseLock calls eval script", async () => {
    await expect(rc.redisReleaseLock("lock-key", "tok")).resolves.toBeUndefined();
  });

  it("redisDeleteByPrefix with no matching keys (scan returns empty)", async () => {
    const client = currentClient();
    client.scan.mockResolvedValueOnce(["0", []]);
    const count = await rc.redisDeleteByPrefix("pref");
    expect(count).toBe(0);
  });

  it("redisDeleteByPrefix with matching keys", async () => {
    const client = currentClient();
    client.scan
      .mockResolvedValueOnce(["1", ["bmad:cache:pref:key1"]])
      .mockResolvedValueOnce(["0", []]);
    client.del.mockResolvedValue(1);
    const count = await rc.redisDeleteByPrefix("pref");
    expect(count).toBe(1);
  });

  // ready 時 INCR 採用世代、close 後 bump、raw key 不帶世代
  it("adopts generation on ready, bumps on close, raw keys bypass generation", async () => {
    const client = currentClient();
    const handlers = Object.fromEntries(
      client.on.mock.calls.map(([event, fn]: [string, () => void]) => [event, fn])
    );
    client.incr.mockClear();
    client.get.mockResolvedValueOnce("7");
    handlers.ready!();
    await Promise.resolve();
    await Promise.resolve();
    // 乾淨 ready 只 GET 採用，不 INCR（避免全叢集清快取）
    expect(client.incr).not.toHaveBeenCalledWith("bmad:cache-gen");
    await rc.redisSetJson("k", { v: 1 }, 30);
    expect(client.set).toHaveBeenLastCalledWith("bmad:cache:g7:k", expect.any(String), "EX", 30);

    handlers.close!();
    // close 後 redisReady=false，set 為 no-op；ready 回來世代再 INCR 採用
    client.incr.mockResolvedValueOnce(9);
    handlers.ready!();
    await new Promise((r) => setImmediate(r));
    await rc.redisSetJson("k", { v: 2 }, 30);
    expect(client.set).toHaveBeenLastCalledWith("bmad:cache:g9:k", expect.any(String), "EX", 30);

    await rc.redisGetJsonRaw("state", z.unknown());
    expect(client.get).toHaveBeenLastCalledWith("bmad:cache:raw:state");
  });

  // INCR 值不比本機世代大時 incrby 補推
  it("incrby pushes generation above local when redis value lags", async () => {
    const client = currentClient();
    const handlers = Object.fromEntries(
      client.on.mock.calls.map(([event, fn]: [string, () => void]) => [event, fn])
    );
    handlers.close!(); // 髒世代才走 INCR 路徑
    client.incr.mockResolvedValueOnce(0);
    handlers.ready!();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(client.incrby).toHaveBeenCalledWith("bmad:cache-gen", 9);
    await rc.redisSetJson("k", { v: 1 }, 30);
    expect(client.set).toHaveBeenLastCalledWith("bmad:cache:g8:k", expect.any(String), "EX", 30);
  });
});

describe("redis-client – connection failure fallback", () => {
  let rc: typeof import("../redis-client");

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:9999";

    const failingInstance = {
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    };
    const mockFailingRedis = jest.fn().mockImplementation(() => failingInstance);

    jest.mock("ioredis", () => ({ __esModule: true, default: mockFailingRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    rc = await import("../redis-client");
    await rc.initRedis();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("isRedisReady is false after failed connection", () => {
    expect(rc.isRedisReady()).toBe(false);
  });

  it("getBullMQConnectionOptions returns options from REDIS_URL even before ready (BG)", () => {
    // 佇列 singleton 在模組載入時選 adapter，initRedis 尚未跑；
    // 以 redisReady 為門檻會讓 BullMQ 永遠選不到。
    const opts = rc.getBullMQConnectionOptions();
    expect(opts?.host).toBe("localhost");
    expect(opts?.port).toBe(9999);
  });
});

describe("redis-client – getBullMQConnectionOptions with invalid URL", () => {
  it("returns null on invalid URL", async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    const workingInstance = {
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockResolvedValue(undefined),
    };
    const mockWorkingRedis = jest.fn().mockImplementation(() => workingInstance);
    jest.mock("ioredis", () => ({ __esModule: true, default: mockWorkingRedis }));

    const rc2 = await import("../redis-client");
    await rc2.initRedis();

    // Now override env to invalid URL and call getBullMQConnectionOptions
    process.env.REDIS_URL = "not-a-valid-url://@@@@";
    const opts = rc2.getBullMQConnectionOptions();
    expect(opts).toBeNull();
    delete process.env.REDIS_URL;
  });
});

describe("redis-client – error handling paths", () => {
  let rc: typeof import("../redis-client");

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";

    const errorInstance = fake<MockRedisInstance>({
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockRejectedValue(new Error("Redis get error")),
      set: jest.fn().mockRejectedValue(new Error("Redis set error")),
      del: jest.fn().mockRejectedValue(new Error("Redis del error")),
      scan: jest.fn().mockRejectedValue(new Error("Redis scan error")),
      sadd: jest.fn().mockRejectedValue(new Error("Redis sadd error")),
      smembers: jest.fn().mockRejectedValue(new Error("Redis smembers error")),
      zrange: jest.fn().mockRejectedValue(new Error("Redis zrange error")),
      eval: jest.fn().mockRejectedValue(new Error("Redis eval error")),
      incr: jest.fn().mockResolvedValue(7),
      incrby: jest.fn().mockResolvedValue(8),
    });
    const mockErrorRedis = jest.fn().mockImplementation(() => errorInstance);

    jest.mock("ioredis", () => ({ __esModule: true, default: mockErrorRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    rc = await import("../redis-client");
    await rc.initRedis();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("redisGetJsonRaw returns null on error and marks failure", async () => {
    const result = await rc.redisGetJsonRaw("key", z.unknown());
    expect(result).toBeNull();
  });

  // 失敗 WARN 不得寫出 cache key / tag 裡的 viewerId、channelId
  it("does not log raw viewer/channel ids from keys or tags on failure", async () => {
    const { logger } = jest.requireMock("../logger");
    const warn = logger.warn as jest.Mock;
    warn.mockClear();
    const key = "viewer:v-secret-1:channel:c-secret-2:stats:7d";
    await rc.redisGetJsonRaw(key, z.unknown());
    await rc.redisSetJson(key, {}, 60);
    await rc.redisDeleteKey(key);
    await rc.redisTagAddKeys("viewer:v-secret-1", [key], 60);
    await rc.redisTagGetKeys("viewer:v-secret-1");
    await rc.redisTagDelete("viewer:v-secret-1");
    await rc.redisAcquireLock(key, "t", 100);
    await rc.redisReleaseLock(key, "t");
    await rc.redisDeleteByPrefix("viewer:v-secret-1:");
    expect(warn).toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls.map((call) => call[1]));
    expect(logged).not.toContain("v-secret-1");
    expect(logged).not.toContain("c-secret-2");
    expect(logged).toContain("viewer:#");
  });

  it("redisSetJson handles error gracefully", async () => {
    await expect(rc.redisSetJson("key", {}, 60)).resolves.toBeUndefined();
  });

  it("redisDeleteKey handles error gracefully", async () => {
    await expect(rc.redisDeleteKey("key")).resolves.toBeUndefined();
  });

  it("redisDeleteKeys handles error gracefully", async () => {
    expect(await rc.redisDeleteKeys(["k1"])).toBe(0);
  });

  it("redisTagAddKeys handles error gracefully", async () => {
    await expect(rc.redisTagAddKeys("tag", ["k1"], 60)).resolves.toBeUndefined();
  });

  it("redisTagGetKeys returns [] on error", async () => {
    expect(await rc.redisTagGetKeys("tag")).toEqual([]);
  });

  it("redisTagDelete handles error gracefully", async () => {
    await expect(rc.redisTagDelete("tag")).resolves.toBeUndefined();
  });

  it("redisAcquireLock returns unavailable on error", async () => {
    expect(await rc.redisAcquireLock("k", "t", 100)).toEqual({
      state: "unavailable",
      lockKey: null,
    });
  });

  it("redisReleaseLock handles error gracefully", async () => {
    await expect(rc.redisReleaseLock("k", "t")).resolves.toBeUndefined();
  });

  it("redisDeleteByPrefix handles scan error gracefully", async () => {
    expect(await rc.redisDeleteByPrefix("p")).toBe(0);
  });
});

describe("redis-client – circuit breaker open/half-open transitions", () => {
  let rc: typeof import("../redis-client");
  let mockInstance: MockRedisInstance;

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    process.env.REDIS_FAILURE_THRESHOLD = "2";
    process.env.REDIS_CIRCUIT_BREAKER_MS = "100";

    mockInstance = fake<MockRedisInstance>({
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockRejectedValue(new Error("fail")),
      set: jest.fn().mockResolvedValue("OK"),
      incr: jest.fn().mockResolvedValue(7),
      incrby: jest.fn().mockResolvedValue(8),
    });
    const mockCBRedis = jest.fn().mockImplementation(() => mockInstance);

    jest.mock("ioredis", () => ({ __esModule: true, default: mockCBRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    rc = await import("../redis-client");
    await rc.initRedis();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
    delete process.env.REDIS_FAILURE_THRESHOLD;
    delete process.env.REDIS_CIRCUIT_BREAKER_MS;
  });

  it("circuit opens after failure threshold", async () => {
    // Trigger failures to open circuit
    await rc.redisGetJsonRaw("k1", z.unknown()); // fail 1
    await rc.redisGetJsonRaw("k2", z.unknown()); // fail 2 -> circuit opens

    const stats = rc.getRedisCircuitBreakerStats();
    expect(stats.open).toBe(true);
    expect(stats.state).toBe("open");
    expect(stats.openedCount).toBeGreaterThan(0);
  });

  // half-open probe 飛行中失效被跳過要 bump 世代
  it("invalidation skipped during half-open probe bumps generation (JB)", async () => {
    await rc.redisGetJsonRaw("k1", z.unknown());
    await rc.redisGetJsonRaw("k2", z.unknown()); // circuit opens
    expect(rc.getRedisCircuitBreakerStats().state).toBe("open");

    // open 狀態失效不重複 bump
    mockInstance.incr.mockClear();
    await rc.redisDeleteKey("k1");
    expect(mockInstance.incr).not.toHaveBeenCalled();

    // 過熔斷窗，probe 飛行中（get 永不結束）
    await new Promise((r) => setTimeout(r, 150));
    mockInstance.get.mockImplementationOnce(() => new Promise(() => undefined));
    void rc.redisGetJsonRaw("probe", z.unknown());
    await Promise.resolve();

    await rc.redisDeleteKey("k1");
    expect(mockInstance.incr).toHaveBeenCalled();
  });

  // tag 寫入失敗 bump 世代
  it("tag add failure bumps cache generation (JX)", async () => {
    mockInstance.eval = jest.fn().mockRejectedValue(new Error("eval down"));
    mockInstance.incr.mockClear();
    await rc.redisTagAddKeys("viewer:x", ["k1"], 60);
    expect(mockInstance.incr).toHaveBeenCalledWith("bmad:cache-gen");
  });

  it("circuit enters half-open after breaker window", async () => {
    jest.useFakeTimers();

    // Open the circuit
    await rc.redisGetJsonRaw("k1", z.unknown());
    await rc.redisGetJsonRaw("k2", z.unknown());

    // Advance past circuit breaker window
    jest.advanceTimersByTime(200);

    // Next call should attempt (half-open state)
    mockInstance.set.mockResolvedValueOnce("OK");
    // getRedisCircuitBreakerStats to check state
    const stats = rc.getRedisCircuitBreakerStats();
    // remainingOpenMs should be 0 now
    expect(stats.remainingOpenMs).toBe(0);

    jest.useRealTimers();
  });
});

describe("redis-client – reconnect (M4)", () => {
  let rc: typeof import("../redis-client");
  // 這個 describe 自己的 on() 註冊（MockRedis 是共用的，calls 會跨 describe
  // 累積，必須用 import 前的長度切出屬於這次 initRedis 的部分）。
  let myOnCalls: Array<[string, (...args: unknown[]) => void]>;

  function getHandler(event: string): ((...args: unknown[]) => void) | undefined {
    return myOnCalls.find(([name]) => name === event)?.[1];
  }

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    // jest.resetModules() does not drop mock factories: without re-registering, "ioredis"
    // still resolves to the previous describe's factory (mockCBRedis), not MockRedis.
    jest.mock("ioredis", () => ({ __esModule: true, default: MockRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    const onCallsBefore = mockRedisInstance.on.mock.calls.length;
    rc = await import("../redis-client");
    await rc.initRedis();
    myOnCalls = mockRedisInstance.on.mock.calls.slice(onCallsBefore) as Array<
      [string, (...args: unknown[]) => void]
    >;
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("retryStrategy returns a bounded delay and never null", () => {
    const options = MockRedis.mock.calls[MockRedis.mock.calls.length - 1][1] as {
      retryStrategy: (times: number) => number | null;
    };
    expect(options.retryStrategy(1)).toBe(50);
    expect(options.retryStrategy(10)).toBe(500);
    expect(options.retryStrategy(40)).toBe(2000);
    expect(options.retryStrategy(1000)).toBe(2000);
  });

  it("close flips redisReady false, ready flips it back true", () => {
    expect(rc.isRedisReady()).toBe(true);
    expect(rc.getRedisClient()).toBe(mockRedisInstance);

    getHandler("close")?.();
    expect(rc.isRedisReady()).toBe(false);
    expect(rc.getRedisClient()).toBeNull();

    getHandler("ready")?.();
    expect(rc.isRedisReady()).toBe(true);
    expect(rc.getRedisClient()).toBe(mockRedisInstance);
  });

  // client error 以節流 warn 記錄，production 看得到斷線原因又不洗版
  it("logs client errors as throttled warn", async () => {
    const { logger } = jest.requireMock("../logger");
    const warn = logger.warn as jest.Mock;
    warn.mockClear();
    const handler = getHandler("error");
    handler?.(new Error("connect ECONNREFUSED"));
    handler?.(new Error("connect ECONNREFUSED"));
    handler?.(new Error("connect ECONNREFUSED"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Redis", "Redis client error", expect.any(Error));
  });

  it("end flips redisReady false", () => {
    expect(rc.isRedisReady()).toBe(true);
    getHandler("end")?.();
    expect(rc.isRedisReady()).toBe(false);
    expect(rc.getRedisClient()).toBeNull();
  });
});

describe("redis-client – initially-down Redis heals via reconnect (M4)", () => {
  let rc: typeof import("../redis-client");
  let failingInstance: { on: jest.Mock; connect: jest.Mock };

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:9999";

    failingInstance = {
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    };
    const mockFailingRedis = jest.fn().mockImplementation(() => failingInstance);

    jest.mock("ioredis", () => ({ __esModule: true, default: mockFailingRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));

    rc = await import("../redis-client");
    await rc.initRedis();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("initRedis returns false while down, but a later ready event restores it", () => {
    expect(rc.isRedisReady()).toBe(false);
    expect(rc.getRedisClient()).toBeNull();

    const readyHandler = failingInstance.on.mock.calls.find(
      ([name]: [string]) => name === "ready"
    )?.[1] as (() => void) | undefined;
    expect(readyHandler).toBeDefined();
    readyHandler?.();

    expect(rc.isRedisReady()).toBe(true);
    expect(rc.getRedisClient()).toBe(failingInstance);
  });
});

// 世代 adopt 失敗時不開放
// Redis 讀寫（不落在 g0），adopt 成功後才恢復
describe("redis-client – generation adopt gate", () => {
  it("blocks reads until adopt succeeds, then recovers", async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    process.env.REDIS_CIRCUIT_BREAKER_MS = "0"; // adopt 重試節流歸零
    const mockGateInstance = fake<MockRedisInstance>({
      on: jest.fn().mockReturnThis(),
      connect: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(JSON.stringify({ data: "test" })),
      incr: jest.fn().mockRejectedValueOnce(new Error("READONLY")).mockResolvedValue(7),
      incrby: jest.fn().mockResolvedValue(8),
    });
    jest.mock("ioredis", () => ({
      __esModule: true,
      default: jest.fn().mockImplementation(() => mockGateInstance),
    }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    const rc = await import("../redis-client");
    await rc.initRedis();
    // adopt 失敗：讀取不打 Redis、回 null（get 只被 adopt 用過一次）
    await expect(rc.redisGetJsonRaw("k", z.unknown())).resolves.toBeNull();
    expect(mockGateInstance.get).not.toHaveBeenCalled();
    // 上一次讀取觸發節流重試 adopt（第二次 INCR 成功）後恢復
    await new Promise((r) => setImmediate(r));
    await expect(rc.redisGetJsonRaw("k", z.unknown())).resolves.toEqual({ data: "test" });
    delete process.env.REDIS_URL;
    delete process.env.REDIS_CIRCUIT_BREAKER_MS;
  });
});

// Redis 卡 LOADING 時 connect() 永不返回，initRedis 30 秒
// 總時限降級續行；晚到 ready 恢復且世代只 INCR 一次。
describe("redis-client – init total timeout (ZE)", () => {
  let rc: typeof import("../redis-client");
  let mockInstance: MockRedisInstance;
  let handlers: Record<string, () => void>;

  async function setup(connect: jest.Mock, incr?: jest.Mock): Promise<void> {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    handlers = {};
    mockInstance = fake<MockRedisInstance>({
      on: jest.fn((name: string, cb: () => void) => {
        handlers[name] = cb;
        return mockInstance;
      }),
      connect,
      incr: incr ?? jest.fn().mockResolvedValue(7),
      incrby: jest.fn().mockResolvedValue(8),
      get: jest.fn().mockResolvedValue(null),
      status: "connecting",
    });
    jest.mock("ioredis", () => ({
      __esModule: true,
      default: jest.fn().mockImplementation(() => mockInstance),
    }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    rc = await import("../redis-client");
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.REDIS_URL;
  });

  it("connect 永不返回：30 秒回 false，後續呼叫不卡，晚到 ready 恢復且 INCR 一次", async () => {
    let resolveConnect!: () => void;
    await setup(jest.fn(() => new Promise<void>((resolve) => (resolveConnect = resolve))));
    const init = rc.initRedis();
    await jest.advanceTimersByTimeAsync(29_999);
    expect(rc.getRedisCircuitBreakerStats().ready).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(init).resolves.toBe(false);
    // 後續呼叫直接回現值，不再 await 卡死的 connect
    await expect(rc.initRedis()).resolves.toBe(false);

    handlers.ready!();
    expect(rc.isRedisReady()).toBe(true);
    resolveConnect();
    await jest.advanceTimersByTimeAsync(0);
    // ready handler 已 adopt；原流程 gaveUp 不重複 INCR
    expect(mockInstance.incr).toHaveBeenCalledTimes(1);
  });

  it("ready→close→逾時→connect 晚到：isRedisReady 維持 false", async () => {
    let resolveConnect!: () => void;
    await setup(jest.fn(() => new Promise<void>((resolve) => (resolveConnect = resolve))));
    const init = rc.initRedis();
    handlers.ready!();
    expect(rc.isRedisReady()).toBe(true);
    handlers.close!();
    expect(rc.isRedisReady()).toBe(false);

    await jest.advanceTimersByTimeAsync(30_000);
    await expect(init).resolves.toBe(false);
    resolveConnect();
    await jest.advanceTimersByTimeAsync(0);
    expect(rc.isRedisReady()).toBe(false);
  });

  it("connect 完成但 adopt 卡住逾時：回 redisReady 現值 true", async () => {
    let resolveIncr!: (value: number) => void;
    await setup(
      jest.fn().mockResolvedValue(undefined),
      jest.fn(() => new Promise<number>((resolve) => (resolveIncr = resolve)))
    );
    const init = rc.initRedis();
    await jest.advanceTimersByTimeAsync(0);
    expect(rc.isRedisReady()).toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(init).resolves.toBe(true);
    resolveIncr(7);
    await jest.advanceTimersByTimeAsync(0);
  });
});
