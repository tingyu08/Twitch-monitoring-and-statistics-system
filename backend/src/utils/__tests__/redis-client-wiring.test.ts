/**
 * 拆分特徵＋接線測試。
 * 特徵部分在拆分前的原檔上先跑綠，固定拆分最容易弄丟的行為：
 * lastFailureReason 的記錄/不記錄路徑、deleteByPrefix 世代同步後的
 * scan pattern、lock key 的世代數字、跨模組共用熔斷狀態，以及原本
 * 只有真 Redis 測試涵蓋的 redisGetJsonWithTtl /
 * redisMergeFollowSyncState / redisBumpTagVersion 的 mock 層行為。
 * 接線部分（拆分後補上）斷言 facade 與子模組同一 reference。
 */

jest.mock("../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { z } from "zod";

import * as facade from "../redis-client";
import * as core from "../redis-client.core";
import * as cache from "../redis-client.cache";
import * as invalidation from "../redis-client.invalidation";
import * as tags from "../redis-client.tags";
import * as lock from "../redis-client.lock";
import * as bullmq from "../redis-client.bullmq";

type MockInstance = Record<string, jest.Mock>;

function freshMockInstance(): MockInstance {
  return {
    on: jest.fn().mockReturnThis(),
    connect: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(JSON.stringify({ data: "test" })),
    set: jest.fn().mockResolvedValue("OK"),
    del: jest.fn().mockResolvedValue(1),
    scan: jest.fn().mockResolvedValue(["0", []]),
    smembers: jest.fn().mockResolvedValue([]),
    zrange: jest.fn().mockResolvedValue([]),
    eval: jest.fn().mockResolvedValue(1),
    incr: jest.fn().mockResolvedValue(7),
    incrby: jest.fn().mockResolvedValue(8),
    zrem: jest.fn().mockResolvedValue(1),
    srem: jest.fn().mockResolvedValue(1),
    pipeline: jest.fn(),
  };
}

describe("redis-client characterization (AEH)", () => {
  let rc: typeof import("../redis-client");
  let client: MockInstance;

  beforeEach(async () => {
    jest.resetModules();
    process.env.REDIS_URL = "redis://localhost:6379";
    client = freshMockInstance();
    const MockRedis = jest.fn().mockImplementation(() => client);
    jest.mock("ioredis", () => ({ __esModule: true, default: MockRedis }));
    jest.mock("../logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    rc = await import("../redis-client");
    await rc.initRedis(); // incr mock 回 7，世代固定為 g7
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("redisSetJson 失敗記錄 lastFailureReason", async () => {
    client.set!.mockRejectedValueOnce(new Error("MISCONF set failed"));
    await rc.redisSetJson("k", { v: 1 }, 30);
    expect(rc.getRedisCircuitBreakerStats().lastFailureReason).toBe("MISCONF set failed");
  });

  it("redisGetJsonWithTtl 成功回 value 與向上取整的剩餘 TTL", async () => {
    const exec = jest.fn().mockResolvedValue([
      [null, JSON.stringify({ v: 2 })],
      [null, 1500],
    ]);
    const chain = { get: jest.fn().mockReturnThis(), pttl: jest.fn().mockReturnThis(), exec };
    client.pipeline!.mockReturnValue(chain);
    await expect(rc.redisGetJsonWithTtl("k", z.unknown())).resolves.toEqual({
      value: { v: 2 },
      ttlSeconds: 2,
    });
    expect(chain.get).toHaveBeenCalledWith("bmad:cache:g7:k");
    expect(chain.pttl).toHaveBeenCalledWith("bmad:cache:g7:k");
  });

  it("redisGetJsonWithTtl pipeline 單指令錯誤回 null 且不記錄 lastFailureReason", async () => {
    const exec = jest.fn().mockResolvedValue([
      [new Error("pipeline boom"), undefined],
      [null, 1000],
    ]);
    client.pipeline!.mockReturnValue({
      get: jest.fn().mockReturnThis(),
      pttl: jest.fn().mockReturnThis(),
      exec,
    });
    await expect(rc.redisGetJsonWithTtl("k", z.unknown())).resolves.toBeNull();
    expect(rc.getRedisCircuitBreakerStats().lastFailureReason).toBeNull();
  });

  it("redisMergeFollowSyncState 以 raw key 與固定 ARGV 順序呼叫 Lua 並解析回傳", async () => {
    client.eval!.mockResolvedValueOnce(
      JSON.stringify({ pendingSummaryViewerIds: ["a"], updatedAt: 123 })
    );
    const result = await rc.redisMergeFollowSyncState(
      "follow-sync",
      [{ id: "a", addedAt: 10 }],
      ["b"],
      true,
      55,
      3600
    );
    expect(result).toEqual({ pendingSummaryViewerIds: ["a"], updatedAt: 123 });
    const [script, numKeys, key, pending, completed, live, , ttl, cleared] =
      client.eval!.mock.calls[0];
    expect(script).toContain("pendingSummaryViewerIds");
    expect(numKeys).toBe(1);
    expect(key).toBe("bmad:cache:raw:follow-sync");
    expect(JSON.parse(pending)).toEqual([{ id: "a", addedAt: 10 }]);
    expect(JSON.parse(completed)).toEqual(["b"]);
    expect(live).toBe("1");
    expect(ttl).toBe("3600");
    expect(cleared).toBe("55");
  });

  it("redisBumpTagVersion begin/end/無 phase 的 Lua 與 ARGV", async () => {
    await rc.redisBumpTagVersion("tag1", "begin", "m1");
    await rc.redisBumpTagVersion("tag1", "end", "m1");
    await rc.redisBumpTagVersion("tag1");
    const [beginScript, , verKey, invalKey, verTtl, invalTtl, marker] = client.eval!.mock.calls[0];
    expect(beginScript).toContain("ZADD");
    expect(verKey).toBe("bmad:cache-tag-ver:tag1");
    expect(invalKey).toBe("bmad:cache-tag-inval:tag1");
    expect(verTtl).toBe(7 * 24 * 60 * 60);
    expect(invalTtl).toBe(30);
    expect(marker).toBe("m1");
    expect(client.eval!.mock.calls[1][0]).toContain("ZREM");
    expect(client.eval!.mock.calls[2][0]).not.toContain("ZADD");
    expect(client.eval!.mock.calls[2][0]).not.toContain("ZREM");
  });

  it("redisDeleteByPrefix 世代同步到較大值後 scan pattern 用新世代", async () => {
    const onAdopted = jest.fn();
    rc.setOnCacheGenerationAdopted(onAdopted);
    client.get!.mockResolvedValueOnce("9");
    await rc.redisDeleteByPrefix("viewer:");
    expect(client.scan).toHaveBeenCalledWith("0", "MATCH", "bmad:cache:g9:viewer:*", "COUNT", 200);
    expect(onAdopted).toHaveBeenCalledTimes(1);
    rc.setOnCacheGenerationAdopted(null);
  });

  it("redisDeleteByPrefix 世代同步失敗回 0 且不記錄 lastFailureReason", async () => {
    client.get!.mockRejectedValueOnce(new Error("sync boom"));
    await expect(rc.redisDeleteByPrefix("viewer:")).resolves.toBe(0);
    expect(client.scan).not.toHaveBeenCalled();
    expect(rc.getRedisCircuitBreakerStats().lastFailureReason).toBeNull();
  });

  it("redisAcquireLock 回傳含世代數字的完整 lockKey", async () => {
    await expect(rc.redisAcquireLock("k", "tok", 1000)).resolves.toEqual({
      state: "acquired",
      lockKey: "bmad:cache:lock:g7:k",
    });
    expect(client.set).toHaveBeenCalledWith("bmad:cache:lock:g7:k", "tok", "PX", 1000, "NX");
  });

  it("tags 失敗打開熔斷後 cache 與 lock 共用同一熔斷狀態", async () => {
    client.eval!.mockRejectedValue(new Error("eval down"));
    for (let i = 0; i < 5; i += 1) {
      await rc.redisTagAddKeys("tag1", ["k"], 60);
    }
    expect(rc.getRedisCircuitBreakerStats().open).toBe(true);
    await expect(rc.redisAcquireLock("k", "tok", 1000)).resolves.toEqual({
      state: "unavailable",
      lockKey: null,
    });
    client.set!.mockClear();
    await rc.redisSetJson("k", { v: 1 }, 30);
    expect(client.set).not.toHaveBeenCalled();
  });
});

describe("redis-client wiring (AEH)", () => {
  it("facade export 清單恰為公開 API 23 個，不外洩內部 helper", () => {
    expect(Object.keys(facade).sort()).toEqual(
      [
        "getBullMQConnectionOptions",
        "getRedisCacheParseFailureCount",
        "getRedisCircuitBreakerStats",
        "getRedisClient",
        "initRedis",
        "isRedisEnabled",
        "isRedisReady",
        "redisAcquireLock",
        "redisBumpTagVersion",
        "redisDeleteByPrefix",
        "redisDeleteKey",
        "redisDeleteKeys",
        "redisGetJsonRaw",
        "redisGetJsonWithTtl",
        "redisGetTagVersions",
        "redisMergeFollowSyncState",
        "redisReleaseLock",
        "redisSetJson",
        "redisSetJsonForFill",
        "redisTagAddKeys",
        "redisTagDelete",
        "redisTagGetKeys",
        "setOnCacheGenerationAdopted",
      ].sort()
    );
  });

  it("facade 每個 export 與子模組 export 為同一 reference", () => {
    const pairs: Array<[unknown, unknown]> = [
      [facade.setOnCacheGenerationAdopted, core.setOnCacheGenerationAdopted],
      [facade.isRedisEnabled, core.isRedisEnabled],
      [facade.isRedisReady, core.isRedisReady],
      [facade.getRedisClient, core.getRedisClient],
      [facade.initRedis, core.initRedis],
      [facade.getRedisCircuitBreakerStats, core.getRedisCircuitBreakerStats],
      [facade.redisGetJsonWithTtl, cache.redisGetJsonWithTtl],
      [facade.getRedisCacheParseFailureCount, cache.getRedisCacheParseFailureCount],
      [facade.redisSetJson, cache.redisSetJson],
      [facade.redisGetJsonRaw, cache.redisGetJsonRaw],
      [facade.redisMergeFollowSyncState, cache.redisMergeFollowSyncState],
      [facade.redisDeleteKey, invalidation.redisDeleteKey],
      [facade.redisDeleteKeys, invalidation.redisDeleteKeys],
      [facade.redisDeleteByPrefix, invalidation.redisDeleteByPrefix],
      [facade.redisTagAddKeys, tags.redisTagAddKeys],
      [facade.redisTagGetKeys, tags.redisTagGetKeys],
      [facade.redisTagDelete, tags.redisTagDelete],
      [facade.redisGetTagVersions, tags.redisGetTagVersions],
      [facade.redisBumpTagVersion, tags.redisBumpTagVersion],
      [facade.redisSetJsonForFill, tags.redisSetJsonForFill],
      [facade.redisAcquireLock, lock.redisAcquireLock],
      [facade.redisReleaseLock, lock.redisReleaseLock],
      [facade.getBullMQConnectionOptions, bullmq.getBullMQConnectionOptions],
    ];
    for (const [fromFacade, fromModule] of pairs) {
      expect(fromFacade).toBe(fromModule);
    }
  });
});
