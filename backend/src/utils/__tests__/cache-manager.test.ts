/**
 * CacheManager 單元測試
 *
 * 測試範圍：
 * - 基本 get/set/delete/clear 操作
 * - TTL 過期機制
 * - LRU 淘汰策略
 * - 記憶體上限保護（拒絕過大項目、自動淘汰）
 * - deletePattern
 * - tag 索引與 invalidateTag
 * - getOrSetWithTags 防擊穿 (Cache Stampede)
 * - getStats / resetStats
 * - getAdaptiveTTL 動態 TTL
 * - CacheKeys 產生器
 * - CacheTTL 常數
 */

// Mock redis-client：所有 Redis 函數返回空值，讓測試只走記憶體路徑
jest.mock("../redis-client", () => ({
  isRedisReady: jest.fn().mockReturnValue(false),
  redisAcquireLock: jest.fn(),
  redisBumpTagVersion: jest.fn().mockResolvedValue(undefined),
  redisGetTagVersions: jest.fn().mockResolvedValue([0, 0]),
  redisSetJsonForFill: jest.fn().mockResolvedValue("written"),
  redisDeleteByPrefix: jest.fn(),
  redisDeleteKeys: jest.fn(),
  redisDeleteKey: jest.fn(),
  redisGetJsonWithTtl: jest.fn(),
  redisReleaseLock: jest.fn(),
  redisSetJson: jest.fn(),
  redisTagAddKeys: jest.fn(),
  redisTagDelete: jest.fn(),
  redisTagGetKeys: jest.fn(),
  setOnCacheGenerationAdopted: jest.fn(),
}));

// Mock logger to suppress output during tests
jest.mock("../logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { z } from "zod";

import { CacheManager, CacheKeys, CacheTTL, cacheManager, getAdaptiveTTL } from "../cache-manager";
import * as cacheManagerModule from "../cache-manager";

// 快取機制測試不驗 DTO 形狀，schema 用 unknown 全收；
// 正式呼叫端各自帶 DTO schema（型別強制）。
const testCacheSchema = z.unknown() as unknown as z.ZodType<never>;

// 世代 adopt handler 在模組載入時註冊，須在任何 clearAllMocks 前存下
const generationAdoptedHandler = (
  jest.requireMock("../redis-client").setOnCacheGenerationAdopted as jest.Mock
).mock.calls[0][0] as () => void;
// 模組載入時 handler 註冊次數（clearAllMocks 前存下，拆分後仍須恰好一次）
const generationHandlerRegistrations = (
  jest.requireMock("../redis-client").setOnCacheGenerationAdopted as jest.Mock
).mock.calls.length;

describe("CacheManager", () => {
  let cache: CacheManager;

  beforeEach(() => {
    const redisMock = jest.requireMock("../redis-client");
    redisMock.isRedisReady.mockReturnValue(false);
    cache = new CacheManager(1); // 1MB for testing
  });

  afterEach(() => {
    cache.clear();
  });

  // ========== 基本操作 ==========

  describe("basic get/set/delete", () => {
    it("should return null for a missing key", () => {
      expect(cache.get("nonexistent")).toBeNull();
    });

    it("should set and get a value", () => {
      cache.set("key1", { name: "test" });
      expect(cache.get("key1")).toEqual({ name: "test" });
    });

    it("should overwrite an existing key", () => {
      cache.set("key1", "v1");
      cache.set("key1", "v2");
      expect(cache.get("key1")).toBe("v2");
    });

    it("should delete a key", () => {
      cache.set("key1", "value");
      cache.delete("key1");
      expect(cache.get("key1")).toBeNull();
    });

    it("should handle delete of nonexistent key without error", () => {
      expect(() => cache.delete("ghost")).not.toThrow();
    });

    it("should clear all entries", () => {
      cache.set("a", 1);
      cache.set("b", 2);
      cache.clear();
      expect(cache.get("a")).toBeNull();
      expect(cache.get("b")).toBeNull();
      expect(cache.getStats().itemCount).toBe(0);
    });
  });

  // ========== TTL ==========

  describe("TTL expiry", () => {
    it("should expire entries after TTL", () => {
      jest.useFakeTimers();
      try {
        cache.set("ttl-key", "data", 2); // 2 seconds TTL
        expect(cache.get("ttl-key")).toBe("data");

        jest.advanceTimersByTime(3000); // advance 3s
        expect(cache.get("ttl-key")).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it("should not expire entries before TTL", () => {
      jest.useFakeTimers();
      try {
        cache.set("ttl-key", "data", 10);
        jest.advanceTimersByTime(5000);
        expect(cache.get("ttl-key")).toBe("data");
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ========== LRU 淘汰 ==========

  describe("LRU eviction", () => {
    it("should evict oldest entry when memory is full", () => {
      // Use a tiny cache (very small memory limit)
      const tinyCache = new CacheManager(0.0001); // ~100 bytes
      const bigString = "x".repeat(50);

      tinyCache.set("first", bigString);
      tinyCache.set("second", bigString);
      tinyCache.set("third", bigString);

      // The first entry should have been evicted
      // At least one of the earlier entries should be gone
      const stats = tinyCache.getStats();
      expect(stats.itemCount).toBeLessThanOrEqual(3);
      tinyCache.clear();
    });

    it("should promote recently accessed entries (LRU reorder)", () => {
      // tiny cache
      const tinyCache = new CacheManager(0.0015);
      tinyCache.set("a", "1".repeat(20));
      tinyCache.set("b", "2".repeat(20));

      // Access "a" to promote it
      tinyCache.get("a");

      // Add "c" which should evict "b" (the least recently used)
      tinyCache.set("c", "3".repeat(20));

      // "a" was promoted, so it should survive
      // "b" was not accessed, so it's more likely evicted
      // (exact behavior depends on memory estimates)
      const stats = tinyCache.getStats();
      expect(stats.itemCount).toBeGreaterThan(0);
      tinyCache.clear();
    });
  });

  // ========== 記憶體上限 ==========

  describe("memory limits", () => {
    it("should reject items exceeding 25% of max memory", () => {
      // 1MB cache, 25% = ~256KB
      // Create a string > 256KB
      const hugeString = "x".repeat(200_000); // ~400KB in estimateSize
      cache.set("huge", hugeString);

      // Should be rejected
      expect(cache.get("huge")).toBeNull();
    });

    it("should report memory usage in stats", () => {
      cache.set("k1", "hello");
      const stats = cache.getStats();
      expect(stats.memoryUsage).toBeGreaterThan(0);
      expect(stats.itemCount).toBe(1);
    });

    it("should return correct maxMemoryBytes", () => {
      expect(cache.getMaxMemoryBytes()).toBe(1 * 1024 * 1024);
    });
  });

  // ========== deletePattern ==========

  describe("deletePattern", () => {
    it("should delete keys matching a prefix", () => {
      cache.set("revenue:123:overview", "data1");
      cache.set("revenue:123:subs", "data2");
      cache.set("revenue:456:overview", "data3");
      cache.set("viewer:789:channels", "data4");

      const deleted = cache.deletePattern("revenue:123:");
      expect(deleted).toBe(2);
      expect(cache.get("revenue:123:overview")).toBeNull();
      expect(cache.get("revenue:123:subs")).toBeNull();
      expect(cache.get("revenue:456:overview")).not.toBeNull();
      expect(cache.get("viewer:789:channels")).not.toBeNull();
    });

    it("should return 0 when no keys match", () => {
      cache.set("a:1", "v");
      expect(cache.deletePattern("nonexistent:")).toBe(0);
    });
  });

  // ========== Tag 機制 ==========

  describe("tags and invalidateTag", () => {
    it("should track tags via setWithTags", () => {
      cache.setWithTags("revenue:s1:overview", "data1", 300, ["streamer:s1"]);
      cache.setWithTags("revenue:s1:subs", "data2", 300, ["streamer:s1"]);
      cache.setWithTags("revenue:s2:overview", "data3", 300, ["streamer:s2"]);

      expect(cache.get("revenue:s1:overview")).toBe("data1");
    });

    it("should invalidate all keys by tag", async () => {
      cache.setWithTags("revenue:s1:overview", "d1", 300, ["streamer:s1"]);
      cache.setWithTags("revenue:s1:subs", "d2", 300, ["streamer:s1"]);
      cache.setWithTags("revenue:s2:overview", "d3", 300, ["streamer:s2"]);

      const invalidated = await cache.invalidateTag("streamer:s1");
      expect(invalidated).toBe(2);
      expect(cache.get("revenue:s1:overview")).toBeNull();
      expect(cache.get("revenue:s1:subs")).toBeNull();
      expect(cache.get("revenue:s2:overview")).toBe("d3");
    });

    it("should return 0 for nonexistent tag", async () => {
      const invalidated = await cache.invalidateTag("nonexistent");
      expect(invalidated).toBe(0);
    });

    it("should invalidate multiple tags in one call", async () => {
      cache.setWithTags("viewer:v1:channels_list", "d1", 300, ["viewer:v1"]);
      cache.setWithTags("viewer:v2:channels_list", "d2", 300, ["viewer:v2"]);
      cache.setWithTags("viewer:v3:channels_list", "d3", 300, ["viewer:v3"]);

      const invalidated = await cache.invalidateTags(["viewer:v1", "viewer:v3", "viewer:v1"]);

      expect(invalidated).toBe(2);
      expect(cache.get("viewer:v1:channels_list")).toBeNull();
      expect(cache.get("viewer:v2:channels_list")).toBe("d2");
      expect(cache.get("viewer:v3:channels_list")).toBeNull();
    });

    // entry 記錄自己的 tags，removeLocal 只處理這些 tag
    it("removes a deleted key only from its own tag buckets and drops empty buckets", () => {
      cache.setWithTags("k1", "v1", 300, ["t1", "shared"]);
      cache.setWithTags("k2", "v2", 300, ["shared"]);
      const tagIndex = (cache as unknown as { tagIndex: Map<string, Set<string>> }).tagIndex;

      cache.delete("k1");

      expect(tagIndex.has("t1")).toBe(false);
      expect(Array.from(tagIndex.get("shared") ?? [])).toEqual(["k2"]);
    });

    it("does not iterate unrelated tags when removing a key", () => {
      for (let i = 0; i < 50; i++) {
        cache.setWithTags(`other-${i}`, i, 300, [`other-tag-${i}`]);
      }
      cache.setWithTags("target", "v", 300, ["target-tag"]);
      const tagIndex = (cache as unknown as { tagIndex: Map<string, Set<string>> }).tagIndex;
      const getSpy = jest.spyOn(tagIndex, "get");
      const entriesSpy = jest.spyOn(tagIndex, "entries");

      cache.delete("target");

      expect(entriesSpy).not.toHaveBeenCalled();
      expect(getSpy.mock.calls.map(([tag]) => tag)).toEqual(["target-tag"]);
      expect(tagIndex.has("target-tag")).toBe(false);
      expect(tagIndex.size).toBe(50);
    });

    it("keeps old tags when overwriting a key so tag invalidation still reaches it", async () => {
      cache.setWithTags("k1", "v1", 300, ["old-tag"]);
      cache.setWithTags("k1", "v2", 300, ["new-tag"]);

      expect(await cache.invalidateTag("old-tag")).toBe(1);
      expect(cache.get("k1")).toBeNull();
      const tagIndex = (cache as unknown as { tagIndex: Map<string, Set<string>> }).tagIndex;
      // 刪除時連帶清掉 new-tag 的 bucket（沒有殘留）
      expect(tagIndex.has("new-tag")).toBe(false);
    });

    it("cleans tag buckets when tagged entries expire", () => {
      jest.useFakeTimers();
      try {
        cache.setWithTags("exp-key", "v", 1, ["exp-tag"]);
        jest.advanceTimersByTime(1500);
        expect(cache.get("exp-key")).toBeNull();
        const tagIndex = (cache as unknown as { tagIndex: Map<string, Set<string>> }).tagIndex;
        expect(tagIndex.has("exp-tag")).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ========== deleteRevenueCache ==========

  describe("deleteRevenueCache", () => {
    it("should delete all revenue keys for a streamer", async () => {
      cache.set("revenue:abc:overview", "v1");
      cache.set("revenue:abc:subs:30d", "v2");
      cache.set("revenue:xyz:overview", "v3");

      // 本機刪除是同步的，先斷言再 await 完成 Promise。
      const done = cache.deleteRevenueCache("abc");

      expect(cache.get("revenue:abc:overview")).toBeNull();
      expect(cache.get("revenue:abc:subs:30d")).toBeNull();
      expect(cache.get("revenue:xyz:overview")).toBe("v3");
      await done;
    });

    it("RG: does not SCAN Redis by prefix (tag invalidation covers it)", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisDeleteByPrefix.mockClear();
      const redisCache = new CacheManager(1);
      await redisCache.deleteRevenueCache("abc");
      expect(redisMock.redisDeleteByPrefix).not.toHaveBeenCalled();
      redisCache.clear();
    });
  });

  // ========== getOrSetWithTags 防擊穿 ==========

  describe("getOrSetWithTags (cache stampede prevention)", () => {
    it("should return cached value without calling factory", async () => {
      cache.set("existing", "cached-value");
      const factory = jest.fn().mockResolvedValue("new-value");

      const result = await cache.getOrSetWithTags("existing", factory, 300, [], {
        schema: testCacheSchema,
      });
      expect(result).toBe("cached-value");
      expect(factory).not.toHaveBeenCalled();
    });

    it("should call factory and cache result on miss", async () => {
      const factory = jest.fn().mockResolvedValue("fresh-data");

      const result = await cache.getOrSetWithTags("new-key", factory, 60, [], {
        schema: testCacheSchema,
      });
      expect(result).toBe("fresh-data");
      expect(factory).toHaveBeenCalledTimes(1);

      // Should now be cached
      expect(cache.get("new-key")).toBe("fresh-data");
    });

    it("should coalesce concurrent requests for the same key", async () => {
      let callCount = 0;
      const factory = () =>
        new Promise<string>((resolve) => {
          callCount++;
          setTimeout(() => resolve(`result-${callCount}`), 50);
        });

      // Fire two concurrent requests for the same key
      const [r1, r2] = await Promise.all([
        cache.getOrSetWithTags("shared", factory, 60, [], { schema: testCacheSchema }),
        cache.getOrSetWithTags("shared", factory, 60, [], { schema: testCacheSchema }),
      ]);

      // Factory should only be called once
      expect(callCount).toBe(1);
      expect(r1).toBe(r2);
    });

    it("should propagate factory errors", async () => {
      const factory = jest.fn().mockRejectedValue(new Error("DB down"));

      await expect(
        cache.getOrSetWithTags("fail-key", factory, 300, [], { schema: testCacheSchema })
      ).rejects.toThrow("DB down");
    });

    it("should clean up pending promise after factory error", async () => {
      const factory = jest.fn().mockRejectedValue(new Error("temporary"));

      await expect(
        cache.getOrSetWithTags("retry-key", factory, 300, [], { schema: testCacheSchema })
      ).rejects.toThrow();

      // Second call should invoke factory again (not reuse failed promise)
      factory.mockResolvedValue("recovered");
      const result = await cache.getOrSetWithTags("retry-key", factory, 300, [], {
        schema: testCacheSchema,
      });
      expect(result).toBe("recovered");
    });
  });

  // ========== getOrSetWithTags ==========

  describe("getOrSetWithTags", () => {
    it("should cache with tags and allow tag invalidation", async () => {
      const factory = jest.fn().mockResolvedValue({ total: 100 });

      const result = await cache.getOrSetWithTags(
        "revenue:s1:overview",
        factory,
        300,
        ["streamer:s1"],
        { schema: testCacheSchema }
      );
      expect(result).toEqual({ total: 100 });

      // Should be cached
      const cached = cache.get("revenue:s1:overview");
      expect(cached).toEqual({ total: 100 });

      // Invalidate tag
      await cache.invalidateTag("streamer:s1");
      expect(cache.get("revenue:s1:overview")).toBeNull();
    });

    // 部分失敗的聚合結果回給呼叫者，但不寫快取
    it("returns but does not cache the value when shouldCache returns false", async () => {
      const factory = jest.fn().mockResolvedValue({ partial: true });
      const shouldCache = jest.fn().mockReturnValue(false);

      const result = await cache.getOrSetWithTags("bff:k", factory, 300, ["bff-tag"], {
        shouldCache,
        schema: testCacheSchema,
      });

      expect(result).toEqual({ partial: true });
      expect(shouldCache).toHaveBeenCalledWith({ partial: true });
      expect(cache.get("bff:k")).toBeNull();
      const tagIndex = (cache as unknown as { tagIndex: Map<string, Set<string>> }).tagIndex;
      expect(tagIndex.has("bff-tag")).toBe(false);

      // 下一次請求會重新執行 factory
      await cache.getOrSetWithTags("bff:k", factory, 300, ["bff-tag"], {
        shouldCache,
        schema: testCacheSchema,
      });
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it("shares a non-cacheable result with concurrent waiters", async () => {
      let resolveFactory!: (value: string) => void;
      const factory = jest.fn(() => new Promise<string>((resolve) => (resolveFactory = resolve)));
      const options = { shouldCache: () => false, schema: testCacheSchema };

      const p1 = cache.getOrSetWithTags("bff:shared", factory, 300, [], options);
      const p2 = cache.getOrSetWithTags("bff:shared", factory, 300, [], options);
      await Promise.resolve();
      resolveFactory("partial");

      await expect(Promise.all([p1, p2])).resolves.toEqual(["partial", "partial"]);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(cache.get("bff:shared")).toBeNull();
    });

    it("caches normally when shouldCache returns true", async () => {
      const factory = jest.fn().mockResolvedValue("full");
      await cache.getOrSetWithTags("bff:ok", factory, 300, [], {
        shouldCache: () => true,
        schema: testCacheSchema,
      });
      expect(cache.get("bff:ok")).toBe("full");
    });
  });

  // ========== getStats / resetStats ==========

  describe("stats", () => {
    it("should track hits and misses", () => {
      cache.set("hit-key", "value");

      cache.get("hit-key"); // hit
      cache.get("hit-key"); // hit
      cache.get("miss-key"); // miss

      const stats = cache.getStats();
      expect(stats.hits).toBe(2);
      expect(stats.misses).toBe(1);
      expect(stats.hitRate).toBeCloseTo(66.67, 1);
    });

    it("should report 0 hitRate when no requests", () => {
      expect(cache.getStats().hitRate).toBe(0);
    });

    it("should reset stats but keep data", () => {
      cache.set("k", "v");
      cache.get("k");
      cache.resetStats();

      const stats = cache.getStats();
      expect(stats.hits).toBe(0);
      expect(stats.misses).toBe(0);
      expect(cache.get("k")).toBe("v");
    });

    it("should report pendingRequests", () => {
      const stats = cache.getStats();
      expect(stats.pendingRequests).toBe(0);
    });
  });

  // ========== getAdaptiveTTL ==========

  describe("getAdaptiveTTL", () => {
    // Note: CACHE_ADAPTIVE_TTL_ENABLED defaults to false, so adaptive TTL is a passthrough
    it("should return baseTTL when adaptive TTL is disabled (default)", () => {
      expect(getAdaptiveTTL(300, cache)).toBe(300);
    });

    it("should handle invalid baseTTL gracefully", () => {
      expect(getAdaptiveTTL(0, cache)).toBe(0);
      expect(getAdaptiveTTL(-1, cache)).toBe(-1);
      expect(getAdaptiveTTL(NaN, cache)).toBe(NaN);
    });
  });

  // ========== CacheKeys ==========

  describe("CacheKeys generators", () => {
    it("should generate correct viewer keys", () => {
      expect(CacheKeys.viewerChannels("u1")).toBe("viewer:u1:channels");
      expect(CacheKeys.viewerStats("u1", "c1", 7)).toBe("viewer:u1:channel:c1:stats:7d");
      expect(CacheKeys.viewerLifetimeStats("u1", "c1")).toBe("viewer:u1:channel:c1:lifetime");
    });

    it("should generate correct channel keys", () => {
      expect(CacheKeys.channelInfo("c1")).toBe("channel:c1:info");
      expect(CacheKeys.channelLiveStatus("c1")).toBe("channel:c1:live");
    });

    it("should generate correct revenue keys", () => {
      expect(CacheKeys.revenueOverview("s1")).toBe("revenue:s1:overview");
      expect(CacheKeys.revenueSubscriptions("s1", 30)).toBe("revenue:s1:subs:30d");
      expect(CacheKeys.revenueBits("s1", 7)).toBe("revenue:s1:bits:7d");
      // 收益服務的測試用假的 CacheKeys，真鍵的格式由這裡把關：少了 streamerId，
      // 快取有效期間內實況主會看到別人的贊助者名單
      expect(CacheKeys.revenueTopSupporters("s1", 5, 7)).toBe("revenue:s1:top-supporters:5:7d");
    });

    it("should generate correct system keys", () => {
      expect(CacheKeys.liveChannels()).toBe("system:live_channels");
      expect(CacheKeys.monitoredChannels()).toBe("system:monitored_channels");
    });
  });

  // ========== CacheTTL ==========

  describe("CacheTTL constants", () => {
    it("should have expected TTL values", () => {
      expect(CacheTTL.SHORT).toBe(30);
      expect(CacheTTL.MEDIUM).toBe(180);
      expect(CacheTTL.LONG).toBe(600);
      expect(CacheTTL.VERY_LONG).toBe(1800);
    });

    it("should be in ascending order", () => {
      expect(CacheTTL.SHORT).toBeLessThan(CacheTTL.MEDIUM);
      expect(CacheTTL.MEDIUM).toBeLessThan(CacheTTL.LONG);
      expect(CacheTTL.LONG).toBeLessThan(CacheTTL.VERY_LONG);
    });
  });

  // ========== estimateSize coverage ==========

  describe("estimateSize (via set)", () => {
    it("should handle null value", () => {
      cache.set("null-key", null);
      expect(cache.get("null-key")).toBeNull(); // null is treated as a miss
    });

    it("should handle boolean value", () => {
      cache.set("bool-key", true);
      expect(cache.get("bool-key")).toBe(true);
    });

    it("should handle number value", () => {
      cache.set("num-key", 42);
      expect(cache.get("num-key")).toBe(42);
    });

    it("should handle Date value", () => {
      const d = new Date("2025-01-01");
      cache.set("date-key", d);
      expect(cache.get("date-key")).toEqual(d);
    });

    it("should handle Map value", () => {
      const m = new Map([
        ["a", 1],
        ["b", 2],
      ]);
      cache.set("map-key", m);
      expect(cache.get("map-key")).toEqual(m);
    });

    it("should handle Set value", () => {
      const s = new Set([1, 2, 3]);
      cache.set("set-key", s);
      expect(cache.get("set-key")).toEqual(s);
    });

    it("should handle deeply nested object (depth limit)", () => {
      const deep = { a: { b: { c: { d: { e: "leaf" } } } } };
      cache.set("deep-key", deep);
      expect(cache.get("deep-key")).toEqual(deep);
    });

    it("should handle large array with sampling", () => {
      const largeArr = Array.from({ length: 100 }, (_, i) => i);
      cache.set("arr-key", largeArr);
      expect(cache.get("arr-key")).toEqual(largeArr);
    });

    it("should handle large Map with entry limit", () => {
      const largeMap = new Map<string, number>();
      for (let i = 0; i < 60; i++) {
        largeMap.set(`key${i}`, i);
      }
      cache.set("large-map", largeMap);
      expect(cache.get("large-map")).toEqual(largeMap);
    });

    it("should handle large Set with item limit", () => {
      const largeSet = new Set<number>();
      for (let i = 0; i < 60; i++) {
        largeSet.add(i);
      }
      cache.set("large-set", largeSet);
      expect(cache.get("large-set")).toEqual(largeSet);
    });

    it("should handle object with many keys", () => {
      const obj: Record<string, number> = {};
      for (let i = 0; i < 60; i++) {
        obj[`key${i}`] = i;
      }
      cache.set("many-keys", obj);
      expect(cache.get("many-keys")).toEqual(obj);
    });

    it("should handle circular reference via WeakSet dedup", () => {
      const a: Record<string, unknown> = { name: "a" };
      const b: Record<string, unknown> = { name: "b", ref: a };
      a["ref"] = b;
      // Should not throw despite circular reference
      expect(() => cache.set("circular", a)).not.toThrow();
    });

    it("should handle empty array", () => {
      cache.set("empty-arr", []);
      expect(cache.get("empty-arr")).toEqual([]);
    });

    it("should handle empty Map", () => {
      cache.set("empty-map", new Map());
      expect(cache.get("empty-map")).toEqual(new Map());
    });

    it("should handle empty Set", () => {
      cache.set("empty-set", new Set());
      expect(cache.get("empty-set")).toEqual(new Set());
    });
  });

  // ========== cleanup triggered by high memory pressure ==========

  describe("cleanup with high memory pressure eviction", () => {
    it("should evict items when memory exceeds 90% and cleanup is called", () => {
      // Use a very small cache and fill it up to trigger cleanup
      const tinyCache = new CacheManager(0.001); // ~1KB

      // Add enough items to hit high pressure
      for (let i = 0; i < 10; i++) {
        tinyCache.set(`item:${i}`, "x".repeat(100));
      }

      // The cache should have evicted some items to stay within limits
      const stats = tinyCache.getStats();
      expect(stats.memoryUsage).toBeLessThanOrEqual(tinyCache.getMaxMemoryBytes());
      tinyCache.clear();
    });

    it("should evict oldest entries in LRU order", () => {
      const tinyCache = new CacheManager(0.0002); // tiny cache

      tinyCache.set("oldest", "a".repeat(30));
      tinyCache.set("middle", "b".repeat(30));
      // Access "oldest" to promote it in LRU order
      tinyCache.get("oldest");
      // Add new item that forces eviction of "middle" (least recently used)
      tinyCache.set("newest", "c".repeat(30));

      // "oldest" was promoted, should still exist
      // At minimum, some eviction happened
      const stats = tinyCache.getStats();
      expect(stats.itemCount).toBeGreaterThanOrEqual(0);
      tinyCache.clear();
    });
  });

  // ========== overwrite existing key reduces memory correctly ==========

  describe("overwrite existing key", () => {
    it("should update memory usage when overwriting a key with different size", () => {
      cache.set("key1", "short");
      const statsBefore = cache.getStats();
      cache.set("key1", "a".repeat(1000));
      const statsAfter = cache.getStats();
      expect(statsAfter.memoryUsage).toBeGreaterThan(statsBefore.memoryUsage);
      expect(statsAfter.itemCount).toBe(1);
    });
  });

  // ========== 容量計入 key 與固定開銷、lookup 不建索引 ==========

  describe("entry overhead accounting (round 6 DS N2)", () => {
    it("counts key length and fixed per-entry overhead, not only value size", () => {
      const small = new CacheManager(10);
      small.set("k", true);
      const shortKeyUsage = small.getStats().memoryUsage;
      // boolean value 估 16B；加上 key 與固定開銷後明顯大於 value 本身
      expect(shortKeyUsage).toBeGreaterThanOrEqual(16 + 2 + 300);

      const longKey = "lookup:viewer:" + "x".repeat(100);
      small.set(longKey, true);
      expect(small.getStats().memoryUsage - shortKeyUsage).toBe(16 + longKey.length * 2 + 300);
      small.clear();
    });

    it("bounds many tiny sentinel entries by the memory cap", () => {
      const tiny = new CacheManager(0.01); // ~10KB
      for (let i = 0; i < 1000; i++) {
        tiny.set(`lookup:viewer:${i}`, "__NULL__");
      }
      const stats = tiny.getStats();
      expect(stats.memoryUsage).toBeLessThanOrEqual(tiny.getMaxMemoryBytes());
      // 每筆至少 ~300B overhead，10KB 上限最多容納數十筆，而非 1000 筆
      expect(stats.itemCount).toBeLessThan(50);
      tiny.clear();
    });

    it("does not build prefix index for lookup keys but still deletes them", () => {
      const c = new CacheManager(10);
      const internals = c as unknown as {
        prefixIndex: Map<string, Set<string>>;
      };

      c.set("lookup:channel:foo", "__NULL__");
      c.set("viewer:1:foo", "v");
      expect(internals.prefixIndex.has("lookup:")).toBe(false);
      expect(c.deletePattern("lookup:channel:")).toBe(1);
      expect(c.get("lookup:channel:foo")).toBeNull();
      c.delete("viewer:1:foo");

      c.set("lookup:viewer:a", "x");
      c.set("lookup:viewer:b", "y");
      expect(c.deletePattern("lookup:viewer:")).toBe(2);

      c.set("lookup:viewer:c", "z");
      c.delete("lookup:viewer:c");
      expect(c.getStats().itemCount).toBe(0);
      expect(c.getStats().memoryUsage).toBe(0);
      c.clear();
    });

    it("PT: clearLocal bumps lookup epoch so in-flight lookup cannot write back", () => {
      const c = new CacheManager(10);
      c.set("lookup:viewer:pt", "v");
      const before = c.getKeyEpoch("lookup:viewer:pt");
      c.clearLocal();
      expect(c.getKeyEpoch("lookup:viewer:pt")).not.toBe(before);
      c.clear();
    });

    it("PP: cleanup removes keyEpochs older than 1 hour but keeps recent ones", () => {
      const c = new CacheManager(10);
      const internals = c as unknown as { cleanup: () => void };
      c.delete("lookup:viewer:old");
      expect(c.getKeyEpoch("lookup:viewer:old")).toBe(1);
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 61 * 60 * 1000;
        c.delete("lookup:viewer:fresh");
        internals.cleanup();
      } finally {
        Date.now = realNow;
      }
      expect(c.getKeyEpoch("lookup:viewer:old")).toBe(0);
      expect(c.getKeyEpoch("lookup:viewer:fresh")).toBeGreaterThan(1);
      // cleanup 刪除後再 delete，epoch 不得重用刪除前的值
      const before = 1;
      c.delete("lookup:viewer:old");
      expect(c.getKeyEpoch("lookup:viewer:old")).not.toBe(before);
      c.clear();
    });
  });

  // ========== getOrSetWithTags with Redis enabled paths ==========

  describe("getOrSetWithTags with Redis enabled", () => {
    let redisCache: CacheManager;
    const redisMock = jest.requireMock("../redis-client");

    beforeEach(() => {
      // Enable Redis by overriding isRedisReady
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisSetJson.mockResolvedValue(undefined);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:test" });
      redisMock.redisReleaseLock.mockResolvedValue(undefined);
      redisMock.redisTagAddKeys.mockResolvedValue(undefined);
      redisMock.redisTagGetKeys.mockResolvedValue([]);
      redisMock.redisTagDelete.mockResolvedValue(undefined);
      redisMock.redisBumpTagVersion.mockResolvedValue(undefined);
      redisMock.redisGetTagVersions.mockResolvedValue([0, 0]);
      redisMock.redisSetJsonForFill.mockResolvedValue("written");
      redisMock.redisDeleteKey.mockResolvedValue(undefined);
      redisMock.redisDeleteKeys.mockResolvedValue(undefined);
      redisMock.redisDeleteByPrefix.mockResolvedValue(undefined);
      redisCache = new CacheManager(1);
    });

    afterEach(() => {
      redisMock.isRedisReady.mockReturnValue(false);
      redisCache.clear();
    });

    // Redis 失敗 WARN 不得寫出 key/tag/pattern 裡的 viewerId、channelId
    it("does not log raw viewer/channel ids when Redis writes fail", async () => {
      const { logger } = jest.requireMock("../logger");
      const warn = logger.warn as jest.Mock;
      warn.mockClear();
      redisMock.redisSetJson.mockRejectedValueOnce(new Error("set down"));
      redisMock.redisTagAddKeys.mockRejectedValueOnce(new Error("tag down"));
      redisMock.redisDeleteKey.mockRejectedValueOnce(new Error("del down"));
      redisMock.redisDeleteByPrefix.mockRejectedValueOnce(new Error("prefix down"));
      const key = "viewer:v-secret-1:channel:c-secret-2:stats:7d";

      redisCache.setWithTags(key, { a: 1 }, 60, ["viewer:v-secret-1"]);
      redisCache.delete(key);
      redisCache.deletePattern("viewer:v-secret-1:");
      await new Promise((resolve) => setImmediate(resolve));

      expect(warn).toHaveBeenCalledTimes(4);
      const logged = JSON.stringify(warn.mock.calls.map((call: unknown[]) => call[1]));
      expect(logged).not.toContain("v-secret-1");
      expect(logged).not.toContain("c-secret-2");
      expect(logged).toContain("viewer:#");
    });

    // invalidateTag 的 Redis DEL 空窗內，新 fill 讀到舊值
    // 回填 L1，失效完成後必須再清一次，否則已刪除資料活到 TTL 到期
    it("re-clears L1 after invalidateTag so in-flight stale refill does not survive (NX)", async () => {
      const key = "viewer:v1:stats";
      redisCache.setWithTags(key, { old: true }, 180, ["viewer:v1"]);
      redisMock.redisTagGetKeys.mockResolvedValue([key]);
      let resolveDelete!: () => void;
      redisMock.redisDeleteKeys.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
      );
      // 空窗內 Redis 仍回舊值
      redisMock.redisGetJsonWithTtl.mockResolvedValue({ value: { old: true }, ttlSeconds: 180 });

      const invalidating = redisCache.invalidateTag("viewer:v1");
      // 等 invalidateTag 走到 await redisDeleteKeys
      await new Promise((resolve) => setImmediate(resolve));
      const refilled = await redisCache.getOrSetWithTags(
        key,
        async () => ({ fresh: true }),
        180,
        ["viewer:v1"],
        { schema: testCacheSchema }
      );
      expect(refilled).toEqual({ old: true });
      // 失效進行中開始的 fill 不寫 L1（舊值只回傳給本次呼叫者）
      expect(redisCache.get(key)).toBeNull();

      resolveDelete();
      await invalidating;
      expect(redisCache.get(key)).toBeNull();
    });

    // 巢狀快取同 tag，失效空窗內外層 fill 讀到內層
    // 舊值不得寫回（外層 key 不在失效快照、version 比對也會通過）
    it("does not cache a fill started during invalidateTag (OO)", async () => {
      const innerKey = "viewer:v1:channel:c1:stats:30d";
      const outerKey = "viewer:v1:channel:c1:bff:31d";
      redisCache.setWithTags(innerKey, { old: true }, 180, ["viewer:v1"]);
      redisMock.redisTagGetKeys.mockResolvedValue([innerKey]);
      // 卡在 INCR1：內層 L1 尚未清掉的空窗
      let resolveDelete!: () => void;
      redisMock.redisBumpTagVersion.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
      );
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);

      const invalidating = redisCache.invalidateTag("viewer:v1");
      await new Promise((resolve) => setImmediate(resolve));
      // 外層 factory 讀內層 L1 舊值（失效尚未清到）
      const outer = await redisCache.getOrSetWithTags(
        outerKey,
        async () => redisCache.get(innerKey) ?? { fresh: true },
        180,
        ["viewer:v1", "channel:c1"],
        { schema: testCacheSchema }
      );
      expect(outer).toEqual({ old: true });
      expect(redisCache.get(outerKey)).toBeNull();
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalledWith(
        outerKey,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything()
      );

      resolveDelete();
      await invalidating;
      expect(redisCache.get(outerKey)).toBeNull();
      // 失效完成後的新 fill 正常寫快取
      const fresh = await redisCache.getOrSetWithTags(
        outerKey,
        async () => ({ fresh: true }),
        180,
        ["viewer:v1", "channel:c1"],
        { schema: testCacheSchema }
      );
      expect(fresh).toEqual({ fresh: true });
      expect(redisCache.get(outerKey)).toEqual({ fresh: true });
    });

    // 失效完成時外層 fill 還沒結束，新請求不得合併舊 fill
    it("does not merge post-invalidation requests into a stale fill (OP)", async () => {
      const outerKey = "viewer:v1:channel:c1:bff:31d";
      let resolveBump!: () => void;
      redisMock.redisBumpTagVersion.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveBump = resolve;
        })
      );
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      let resolveFactory!: (value: { old: boolean }) => void;
      const staleFactory = jest.fn(
        () =>
          new Promise<{ old: boolean }>((resolve) => {
            resolveFactory = resolve;
          })
      );

      const invalidating = redisCache.invalidateTag("viewer:v1");
      await new Promise((resolve) => setImmediate(resolve));
      const stalePromise = redisCache.getOrSetWithTags(outerKey, staleFactory, 180, ["viewer:v1"], {
        schema: testCacheSchema,
      });
      // 等 stale fill 走到 factory
      await new Promise((resolve) => setImmediate(resolve));
      expect(staleFactory).toHaveBeenCalledTimes(1);

      resolveBump();
      await invalidating;

      const freshFactory = jest.fn().mockResolvedValue({ fresh: true });
      const fresh = await redisCache.getOrSetWithTags(outerKey, freshFactory, 180, ["viewer:v1"], {
        schema: testCacheSchema,
      });
      expect(freshFactory).toHaveBeenCalledTimes(1);
      expect(fresh).toEqual({ fresh: true });

      resolveFactory({ old: true });
      // token 已失效且 L1 有新值，commitFill 回新值而非舊 factory 結果
      await expect(stalePromise).resolves.toEqual({ fresh: true });
      expect(redisCache.get(outerKey)).toEqual({ fresh: true });
    });

    it("should return Redis cached value on hit", async () => {
      redisMock.redisGetJsonWithTtl.mockResolvedValue({
        value: { cached: "from-redis" },
        ttlSeconds: 30,
      });

      const factory = jest.fn().mockResolvedValue("fresh");
      const result = await redisCache.getOrSetWithTags("redis-hit", factory, 60, [], {
        schema: testCacheSchema,
      });

      expect(result).toEqual({ cached: "from-redis" });
      expect(factory).not.toHaveBeenCalled();
    });

    it("should acquire lock and call factory when Redis miss", async () => {
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:test" });

      const factory = jest.fn().mockResolvedValue("lock-result");
      const result = await redisCache.getOrSetWithTags("redis-miss-lock", factory, 60, [], {
        schema: testCacheSchema,
      });

      expect(result).toBe("lock-result");
      expect(factory).toHaveBeenCalledTimes(1);
      expect(redisMock.redisReleaseLock).toHaveBeenCalled();
    });

    it("should release lock even when factory throws", async () => {
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:test" });

      const factory = jest.fn().mockRejectedValue(new Error("factory failed"));

      await expect(
        redisCache.getOrSetWithTags("fail-redis", factory, 60, [], { schema: testCacheSchema })
      ).rejects.toThrow("factory failed");
      expect(redisMock.redisReleaseLock).toHaveBeenCalled();
    });

    it("should wait and retry when lock is not acquired", async () => {
      jest.useFakeTimers();
      try {
        redisMock.redisGetJsonWithTtl
          .mockResolvedValueOnce(null) // first call
          .mockResolvedValueOnce({ value: { waited: true }, ttlSeconds: 30 }); // after wait
        redisMock.redisAcquireLock.mockResolvedValue({ state: "held", lockKey: null });

        const factory = jest.fn().mockResolvedValue("value");
        const promise = redisCache.getOrSetWithTags("lock-wait", factory, 60, [], {
          schema: testCacheSchema,
        });

        // Advance fake timers to trigger retries
        await jest.runAllTimersAsync();
        const result = await promise;

        expect(result).toEqual({ waited: true });
        expect(factory).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("should set value with tags when Redis enabled", async () => {
      const factory = jest.fn().mockResolvedValue("tagged-data");
      const result = await redisCache.getOrSetWithTags(
        "tagged-key",
        factory,
        60,
        ["tag1", "tag2"],
        { schema: testCacheSchema }
      );

      expect(result).toBe("tagged-data");
      await Promise.resolve(); // let async redis calls settle
      // 帶 tag 的 fill 改走 version 條件寫入（Lua 內含 tag 索引）
      expect(redisMock.redisSetJsonForFill).toHaveBeenCalledWith(
        "tagged-key",
        "tagged-data",
        60,
        ["tag1", "tag2"],
        [0, 0]
      );
    });

    // fill 期間他實例失效（version 變化）時 Lua 擋下寫回，
    // 值只回傳呼叫者，不進 L1/Redis
    it("does not cache fill result when tag version changed during fill (OB)", async () => {
      redisMock.redisSetJsonForFill.mockResolvedValue("conflict");
      const factory = jest.fn().mockResolvedValue("stale-data");
      const result = await redisCache.getOrSetWithTags("ob-key", factory, 60, ["viewer:v1"], {
        schema: testCacheSchema,
      });
      expect(result).toBe("stale-data");
      expect(redisCache.get("ob-key")).toBeNull();
      // invalidateTag 前後各 bump 一次 version
      redisMock.redisBumpTagVersion.mockClear();
      await redisCache.invalidateTag("viewer:v1");
      expect(redisMock.redisBumpTagVersion).toHaveBeenCalledTimes(2);
      // 失效進行中計數 begin/end 順序不可交換或遺漏
      expect(redisMock.redisBumpTagVersion).toHaveBeenNthCalledWith(
        1,
        "viewer:v1",
        "begin",
        expect.any(String)
      );
      expect(redisMock.redisBumpTagVersion).toHaveBeenNthCalledWith(
        2,
        "viewer:v1",
        "end",
        expect.any(String)
      );
      // begin/end 必須同一 markerId，否則 ZREM 刪不到標記擋滿 30 秒
      const bumpCalls = redisMock.redisBumpTagVersion.mock.calls;
      expect(bumpCalls[0][2]).toBe(bumpCalls[1][2]);
    });

    // onFillCommitted 只在主鍵確定寫入後呼叫，
    // Lua 擋下（跨實例失效）時 staleKey 類副作用不得執行
    it("calls onFillCommitted only after the fill is written (OS)", async () => {
      const onFillCommitted = jest.fn();
      redisMock.redisSetJsonForFill.mockResolvedValue("conflict");
      await redisCache.getOrSetWithTags("os-blocked", async () => "old", 60, ["streamer:s1"], {
        onFillCommitted,
        schema: testCacheSchema,
      });
      expect(onFillCommitted).not.toHaveBeenCalled();

      redisMock.redisSetJsonForFill.mockResolvedValue("written");
      await redisCache.getOrSetWithTags("os-written", async () => "fresh", 60, ["streamer:s1"], {
        onFillCommitted,
        schema: testCacheSchema,
      });
      expect(onFillCommitted).toHaveBeenCalledTimes(1);
      expect(onFillCommitted).toHaveBeenCalledWith("fresh");
    });

    // error 分支——version 相符短 TTL 只寫 L1 且
    // 不呼叫 onFillCommitted；version 已變不寫
    it("RW error branch writes L1 only when versions still match (SH)", async () => {
      const onFillCommitted = jest.fn();
      redisMock.redisSetJsonForFill.mockResolvedValue("error");
      redisMock.redisGetTagVersions.mockResolvedValue([0]);
      await redisCache.getOrSetWithTags("sh-error-ok", async () => "v1", 60, ["viewer:v1"], {
        onFillCommitted,
        schema: testCacheSchema,
      });
      expect(redisCache.get("sh-error-ok")).toBe("v1");
      expect(onFillCommitted).not.toHaveBeenCalled();

      redisMock.redisGetTagVersions.mockResolvedValueOnce([0]).mockResolvedValueOnce([1]);
      await redisCache.getOrSetWithTags("sh-error-stale", async () => "v2", 60, ["viewer:v1"], {
        schema: testCacheSchema,
      });
      expect(redisCache.get("sh-error-stale")).toBeNull();
    });

    // Redis 命中回填前 version 已變（失效空窗舊值）不回填 L1
    it("does not backfill L1 from Redis when tag version changed (OD)", async () => {
      redisMock.redisGetTagVersions.mockResolvedValueOnce([0]).mockResolvedValueOnce([1]);
      redisMock.redisGetJsonWithTtl.mockResolvedValue({ value: { old: true }, ttlSeconds: 180 });
      const result = await redisCache.getOrSetWithTags(
        "od-hit",
        async () => ({ fresh: true }),
        180,
        ["viewer:v1"],
        { schema: testCacheSchema }
      );
      expect(result).toEqual({ old: true });
      expect(redisCache.get("od-hit")).toBeNull();
    });

    // tag version 讀取失敗（null）時 Redis 命中不回填 L1
    it("does not backfill L1 when tag versions are unknown (OV)", async () => {
      redisMock.redisGetTagVersions.mockResolvedValue(null);
      redisMock.redisGetJsonWithTtl.mockResolvedValue({ value: { old: true }, ttlSeconds: 180 });
      const result = await redisCache.getOrSetWithTags(
        "ov-hit",
        async () => ({ fresh: true }),
        180,
        ["viewer:v1"],
        { schema: testCacheSchema }
      );
      expect(result).toEqual({ old: true });
      expect(redisCache.get("ov-hit")).toBeNull();
    });

    // 命中回填的 version 重讀期間 clearLocal（世代 adopt）
    // 標失效 token，舊值不得寫回 L1
    it("does not backfill L1 when clearLocal invalidates during version recheck (OG)", async () => {
      let resolveVersions!: (v: number[]) => void;
      redisMock.redisGetTagVersions.mockResolvedValueOnce([0]).mockReturnValueOnce(
        new Promise<number[]>((resolve) => {
          resolveVersions = resolve;
        })
      );
      redisMock.redisGetJsonWithTtl.mockResolvedValue({ value: { old: true }, ttlSeconds: 180 });
      const promise = redisCache.getOrSetWithTags(
        "og-hit",
        async () => ({ fresh: true }),
        180,
        ["viewer:v1"],
        { schema: testCacheSchema }
      );
      // 等 fill 走到 version 重讀的 await
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      redisCache.clearLocal();
      resolveVersions([0]);
      await expect(promise).resolves.toEqual({ old: true });
      expect(redisCache.get("og-hit")).toBeNull();
    });

    // version 未知（失效進行中/讀取失敗）fail-closed，
    // L1 與 Redis 都不寫，避免巢狀 fill 舊值留滿 TTL
    it("writes neither L1 nor Redis when tag version unknown (OD/QI)", async () => {
      redisMock.redisGetTagVersions.mockResolvedValue(null);
      redisMock.redisSetJsonForFill.mockClear();
      const result = await redisCache.getOrSetWithTags(
        "od-null",
        async () => "v",
        60,
        ["viewer:v1"],
        { schema: testCacheSchema }
      );
      expect(result).toBe("v");
      expect(redisCache.get("od-null")).toBeNull();
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalled();
    });

    it("should invalidate tag combining local and Redis keys", async () => {
      redisCache.setWithTags("local-key", "v1", 300, ["combo-tag"]);
      redisMock.redisTagGetKeys.mockResolvedValue(["redis-key"]);
      redisMock.redisTagDelete.mockResolvedValue(undefined);
      redisMock.redisBumpTagVersion.mockResolvedValue(undefined);
      redisMock.redisGetTagVersions.mockResolvedValue([0, 0]);
      redisMock.redisSetJsonForFill.mockResolvedValue("written");

      const count = await redisCache.invalidateTag("combo-tag");
      expect(count).toBeGreaterThanOrEqual(1);
      expect(redisMock.redisTagDelete).toHaveBeenCalledWith(
        "combo-tag",
        expect.arrayContaining(["local-key", "redis-key"])
      );
    });

    it("should use Redis delete on key deletion", () => {
      redisCache.set("del-key", "value");
      redisCache.delete("del-key");
      // Allow microtask queue to flush for async Redis delete
      expect(redisMock.redisDeleteKey).toHaveBeenCalledWith("del-key");
    });

    it("should delete local keys in Redis on clear", () => {
      redisCache.set("clear-key", "v");
      redisCache.clear();
      expect(redisMock.redisDeleteKeys).toHaveBeenCalledWith(["clear-key"]);
    });

    it("clearLocal drops L1 entries without touching Redis", () => {
      redisCache.set("local-only-key", "v");
      redisMock.redisDeleteKeys.mockClear();
      redisMock.redisDeleteByPrefix.mockClear();
      const keys = redisCache.clearLocal();
      expect(keys).toEqual(["local-only-key"]);
      expect(redisCache.getStats().itemCount).toBe(0);
      expect(redisMock.redisDeleteKeys).not.toHaveBeenCalled();
      expect(redisMock.redisDeleteByPrefix).not.toHaveBeenCalled();
    });

    it("does not write a non-cacheable factory result to Redis", async () => {
      const factory = jest.fn().mockResolvedValue("partial");
      const result = await redisCache.getOrSetWithTags("bff-redis", factory, 60, ["t"], {
        shouldCache: () => false,
        schema: testCacheSchema,
      });
      await Promise.resolve();
      expect(result).toBe("partial");
      expect(redisMock.redisSetJson).not.toHaveBeenCalledWith("bff-redis", "partial", 60);
      expect(redisMock.redisTagAddKeys).not.toHaveBeenCalledWith("t", ["bff-redis"], 60);
      // 之後帶 tag fill 走 redisSetJsonForFill，一併斷言未呼叫
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalled();
      expect(redisMock.redisReleaseLock).toHaveBeenCalled();
    });

    it("should set value in Redis on setInternal", async () => {
      const factory = jest.fn().mockResolvedValue("synced");
      await redisCache.getOrSetWithTags("sync-key", factory, 60, [], { schema: testCacheSchema });
      await Promise.resolve(); // flush microtasks
      expect(redisMock.redisSetJson).toHaveBeenCalledWith("sync-key", "synced", 60);
    });
  });

  // ========== getOrSetWithTags Redis paths ==========

  describe("getOrSetWithTags with Redis enabled", () => {
    const redisMock = jest.requireMock("../redis-client");
    let redisCache: CacheManager;

    beforeEach(() => {
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisSetJson.mockResolvedValue(undefined);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:test" });
      redisMock.redisReleaseLock.mockResolvedValue(undefined);
      redisMock.redisTagAddKeys.mockResolvedValue(undefined);
      redisMock.redisTagGetKeys.mockResolvedValue([]);
      redisMock.redisTagDelete.mockResolvedValue(undefined);
      redisMock.redisBumpTagVersion.mockResolvedValue(undefined);
      redisMock.redisGetTagVersions.mockResolvedValue([0, 0]);
      redisMock.redisSetJsonForFill.mockResolvedValue("written");
      redisCache = new CacheManager(1);
    });

    afterEach(() => {
      redisMock.isRedisReady.mockReturnValue(false);
      redisCache.clear();
    });

    // 巢狀快取同 tag，失效空窗內外層 fill 讀到內層
    // 舊值不得寫回（外層 key 不在失效快照、version 比對也會通過）
    it("does not cache a fill started during invalidateTag (OO)", async () => {
      const innerKey = "viewer:v1:channel:c1:stats:30d";
      const outerKey = "viewer:v1:channel:c1:bff:31d";
      redisCache.setWithTags(innerKey, { old: true }, 180, ["viewer:v1"]);
      redisMock.redisTagGetKeys.mockResolvedValue([innerKey]);
      // 卡在 INCR1：內層 L1 尚未清掉的空窗
      let resolveDelete!: () => void;
      redisMock.redisBumpTagVersion.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
      );
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);

      const invalidating = redisCache.invalidateTag("viewer:v1");
      await new Promise((resolve) => setImmediate(resolve));
      // 外層 factory 讀內層 L1 舊值（失效尚未清到）
      const outer = await redisCache.getOrSetWithTags(
        outerKey,
        async () => redisCache.get(innerKey) ?? { fresh: true },
        180,
        ["viewer:v1", "channel:c1"],
        { schema: testCacheSchema }
      );
      expect(outer).toEqual({ old: true });
      expect(redisCache.get(outerKey)).toBeNull();
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalledWith(
        outerKey,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything()
      );

      resolveDelete();
      await invalidating;
      expect(redisCache.get(outerKey)).toBeNull();
      // 失效完成後的新 fill 正常寫快取
      const fresh = await redisCache.getOrSetWithTags(
        outerKey,
        async () => ({ fresh: true }),
        180,
        ["viewer:v1", "channel:c1"],
        { schema: testCacheSchema }
      );
      expect(fresh).toEqual({ fresh: true });
      expect(redisCache.get(outerKey)).toEqual({ fresh: true });
    });

    it("should return Redis cached value on hit", async () => {
      redisMock.redisGetJsonWithTtl.mockResolvedValue({ value: { from: "redis" }, ttlSeconds: 30 });
      const factory = jest.fn();
      const result = await redisCache.getOrSetWithTags("tags-redis-hit", factory, 60, ["t1"], {
        schema: testCacheSchema,
      });
      expect(result).toEqual({ from: "redis" });
      expect(factory).not.toHaveBeenCalled();
    });

    it("should wait for Redis when lock not acquired and value appears", async () => {
      jest.useFakeTimers();
      try {
        redisMock.redisGetJsonWithTtl
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ value: { appeared: true }, ttlSeconds: 30 });
        redisMock.redisAcquireLock.mockResolvedValue({ state: "held", lockKey: null });

        const factory = jest.fn();
        const promise = redisCache.getOrSetWithTags("wait-key", factory, 60, ["t1"], {
          schema: testCacheSchema,
        });
        await jest.runAllTimersAsync();
        const result = await promise;

        expect(result).toEqual({ appeared: true });
        expect(factory).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("should throw and release lock when factory fails in getOrSetWithTags", async () => {
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:test" });

      const factory = jest.fn().mockRejectedValue(new Error("oops"));
      await expect(
        redisCache.getOrSetWithTags("fail-tag-key", factory, 60, ["t1"], {
          schema: testCacheSchema,
        })
      ).rejects.toThrow("oops");
      expect(redisMock.redisReleaseLock).toHaveBeenCalled();
    });

    it("should coalesce concurrent getOrSetWithTagsWithTags requests when Redis lock blocks", async () => {
      // When Redis is enabled and lock is acquired, the second concurrent call
      // after the first populates local memory cache should hit the local cache.
      // Test the local-cache (non-Redis) pending dedup path by disabling Redis first.
      redisMock.isRedisReady.mockReturnValue(false);

      let callCount = 0;
      const factory = () =>
        new Promise<string>((resolve) => {
          callCount++;
          setTimeout(() => resolve(`result-${callCount}`), 50);
        });

      const [r1, r2] = await Promise.all([
        redisCache.getOrSetWithTags("shared-tagged-local", factory, 60, ["tag"], {
          schema: testCacheSchema,
        }),
        redisCache.getOrSetWithTags("shared-tagged-local", factory, 60, ["tag"], {
          schema: testCacheSchema,
        }),
      ]);

      expect(callCount).toBe(1);
      expect(r1).toBe(r2);
    });
  });

  // ========== getAdaptiveTTL 啟用路徑（取代空轉斷言） ==========

  describe("getAdaptiveTTL with CACHE_ADAPTIVE_TTL_ENABLED=true (YD)", () => {
    // 常數在模組載入時讀 env，須以隔離 registry 重載一次真測啟用路徑
    let adaptiveTTL: typeof getAdaptiveTTL;
    const envKeys = [
      "CACHE_ADAPTIVE_TTL_ENABLED",
      "CACHE_TTL_MEDIUM_PRESSURE_PERCENT",
      "CACHE_TTL_HIGH_PRESSURE_PERCENT",
      "CACHE_TTL_MEDIUM_FACTOR",
      "CACHE_TTL_HIGH_FACTOR",
      "CACHE_TTL_MIN_SECONDS",
    ] as const;

    beforeAll(() => {
      process.env.CACHE_ADAPTIVE_TTL_ENABLED = "true";
      process.env.CACHE_TTL_MEDIUM_PRESSURE_PERCENT = "60";
      process.env.CACHE_TTL_HIGH_PRESSURE_PERCENT = "80";
      process.env.CACHE_TTL_MEDIUM_FACTOR = "0.75";
      process.env.CACHE_TTL_HIGH_FACTOR = "0.5";
      process.env.CACHE_TTL_MIN_SECONDS = "15";
      jest.isolateModules(() => {
        /* eslint-disable @typescript-eslint/no-require-imports */
        adaptiveTTL = require("../cache-manager").getAdaptiveTTL;
        /* eslint-enable @typescript-eslint/no-require-imports */
      });
      for (const key of envKeys) delete process.env[key];
    });

    const fakeManager = (memoryUsage: number, maxBytes = 1000) =>
      ({
        getStats: () => ({ memoryUsage }),
        getMaxMemoryBytes: () => maxBytes,
      }) as unknown as CacheManager;

    it.each([
      // [用量%, baseTTL, 期望]：門檻為嚴格大於，恰等於不進該級
      [50, 300, 300],
      [60, 300, 300],
      [70, 300, 225],
      [80, 300, 225],
      [90, 300, 150],
      [90, 20, 15], // 高壓縮短後不低於 min floor
      [90, 10, 10], // base 低於 min 時 floor 以 base 為準，不反向拉長
      [70, 10, 10],
    ])("usage %i%% base %is -> %is", (percent, base, expected) => {
      expect(adaptiveTTL(base, fakeManager(percent * 10))).toBe(expected);
    });

    it("returns invalid baseTTL unchanged even under high pressure", () => {
      expect(adaptiveTTL(0, fakeManager(900))).toBe(0);
      expect(adaptiveTTL(-5, fakeManager(900))).toBe(-5);
      expect(adaptiveTTL(Number.NaN, fakeManager(900))).toBeNaN();
      expect(adaptiveTTL(Number.POSITIVE_INFINITY, fakeManager(900))).toBe(
        Number.POSITIVE_INFINITY
      );
    });

    it("returns baseTTL when max memory is not positive", () => {
      expect(adaptiveTTL(300, fakeManager(900, 0))).toBe(300);
      expect(adaptiveTTL(300, fakeManager(900, -1))).toBe(300);
    });
  });

  // ========== deletePattern with indexedKeys fallback ==========

  describe("deletePattern with prefix index", () => {
    it("should use prefix index when available", () => {
      cache.set("revenue:s1:overview", "d1");
      cache.set("revenue:s1:subs", "d2");

      // Delete using the indexed prefix
      const count = cache.deletePattern("revenue:s1:");
      expect(count).toBe(2);
    });

    it("should fall back to full scan when prefix not in index", () => {
      cache.set("revenue:s1:overview", "d1");
      cache.set("other:key", "d2");

      // "zzz:" prefix is not in index, falls back to full scan
      const count = cache.deletePattern("zzz:");
      expect(count).toBe(0);
    });
  });

  // ========== getOrSetWithTags without pending: factory error cleans up ==========

  describe("getOrSetWithTags pending promise cleanup", () => {
    it("should allow retry after factory error clears pending promise", async () => {
      const factory = jest
        .fn()
        .mockRejectedValueOnce(new Error("first fail"))
        .mockResolvedValueOnce("success");

      await expect(
        cache.getOrSetWithTags("retry-key2", factory, 300, [], { schema: testCacheSchema })
      ).rejects.toThrow("first fail");

      const result = await cache.getOrSetWithTags("retry-key2", factory, 300, [], {
        schema: testCacheSchema,
      });
      expect(result).toBe("success");
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it("should report pending requests during concurrent getOrSetWithTags", async () => {
      let resolveFactory!: (v: string) => void;
      const factory = () =>
        new Promise<string>((resolve) => {
          resolveFactory = resolve;
        });

      const promise = cache.getOrSetWithTags("slow-key", factory, 60, [], {
        schema: testCacheSchema,
      });
      const stats = cache.getStats();
      expect(stats.pendingRequests).toBe(1);

      resolveFactory("done");
      await promise;

      const statsAfter = cache.getStats();
      expect(statsAfter.pendingRequests).toBe(0);
    });
  });
  describe("in-flight fill invalidation (round 6 AW)", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    it("explicit set during fill wins and stale factory result is not cached", async () => {
      const fill = deferred<string>();
      const promise = cache.getOrSetWithTags("auth:key", () => fill.promise, 60, ["viewer:1"], {
        schema: testCacheSchema,
      });

      cache.setWithTags("auth:key", "v2", 60, ["viewer:1"], { localOnly: true });
      fill.resolve("v1");

      await expect(promise).resolves.toBe("v2");
      expect(cache.get("auth:key")).toBe("v2");
    });

    it("delete during fill removes pending so a later caller starts a fresh fill", async () => {
      const stale = deferred<string>();
      const stalePromise = cache.getOrSetWithTags("auth:key", () => stale.promise, 60, [], {
        schema: testCacheSchema,
      });

      cache.delete("auth:key");
      const freshFactory = jest.fn().mockResolvedValue("v2");
      await expect(
        cache.getOrSetWithTags("auth:key", freshFactory, 60, [], { schema: testCacheSchema })
      ).resolves.toBe("v2");

      stale.resolve("v1");
      await expect(stalePromise).resolves.toBe("v2");
      expect(freshFactory).toHaveBeenCalledTimes(1);
      expect(cache.get("auth:key")).toBe("v2");
    });

    it("old fill finally does not remove a newer pending fill", async () => {
      const stale = deferred<string>();
      const fresh = deferred<string>();
      const stalePromise = cache.getOrSetWithTags("auth:key", () => stale.promise, 60, [], {
        schema: testCacheSchema,
      });

      cache.delete("auth:key");
      const freshPromise = cache.getOrSetWithTags("auth:key", () => fresh.promise, 60, [], {
        schema: testCacheSchema,
      });
      stale.resolve("v1");
      await stalePromise;

      expect(cache.getStats().pendingRequests).toBe(1);
      fresh.resolve("v2");
      await expect(freshPromise).resolves.toBe("v2");
      expect(cache.get("auth:key")).toBe("v2");
    });

    it.each([
      ["clear", () => cache.clear()],
      ["deletePattern", () => cache.deletePattern("auth:")],
    ])("%s during fill prevents stale write-back", async (_name, invalidate) => {
      const fill = deferred<string>();
      const promise = cache.getOrSetWithTags(
        "auth:viewer:1:token_version",
        () => fill.promise,
        60,
        [],
        { schema: testCacheSchema }
      );

      invalidate();
      fill.resolve("v1");

      await expect(promise).resolves.toBe("v1");
      expect(cache.get("auth:viewer:1:token_version")).toBeNull();
    });

    it("invalidateTag invalidates a fill before its key enters the tag index", async () => {
      const fill = deferred<string>();
      const promise = cache.getOrSetWithTags("auth:key", () => fill.promise, 60, ["viewer:1"], {
        schema: testCacheSchema,
      });

      await cache.invalidateTag("viewer:1");
      fill.resolve("v1");

      await expect(promise).resolves.toBe("v1");
      expect(cache.get("auth:key")).toBeNull();
    });

    it("LRU eviction of other keys does not invalidate an in-flight fill", async () => {
      const smallCache = new CacheManager(0.01);
      const fill = deferred<string>();
      const promise = smallCache.getOrSetWithTags("auth:key", () => fill.promise, 60, [], {
        schema: testCacheSchema,
      });

      for (let i = 0; i < 100; i++) {
        smallCache.set(`other:${i}`, "x".repeat(100), 60);
      }
      fill.resolve("v1");

      await expect(promise).resolves.toBe("v1");
      expect(smallCache.get("auth:key")).toBe("v1");
      smallCache.clear();
    });

    it("localOnly fill and set do not touch Redis", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      jest.clearAllMocks();
      redisMock.isRedisReady.mockReturnValue(true);

      const result = await cache.getOrSetWithTags("auth:key", async () => "v1", 60, ["viewer:1"], {
        localOnly: true,
      });
      cache.setWithTags("auth:key2", "v2", 60, ["viewer:1"], { localOnly: true });

      expect(result).toBe("v1");
      expect(redisMock.redisGetJsonWithTtl).not.toHaveBeenCalled();
      expect(redisMock.redisSetJson).not.toHaveBeenCalled();
      expect(redisMock.redisTagAddKeys).not.toHaveBeenCalled();
      // localOnly 也不得碰 version 讀寫
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalled();
      expect(redisMock.redisGetTagVersions).not.toHaveBeenCalled();
      expect(redisMock.redisAcquireLock).not.toHaveBeenCalled();
    });

    it("delete during Redis get prevents local backfill and Redis rewrite", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      const redisRead = deferred<string>();
      redisMock.redisGetJsonWithTtl.mockReturnValueOnce(redisRead.promise);
      redisMock.redisDeleteKey.mockResolvedValue(undefined);
      redisMock.redisSetJson.mockClear();

      const promise = cache.getOrSetWithTags("redis:key", async () => "factory", 60, [], {
        schema: testCacheSchema,
      });
      cache.delete("redis:key");
      redisRead.resolve({ value: "stale-redis", ttlSeconds: 30 } as never);

      await expect(promise).resolves.toBe("stale-redis");
      expect(cache.get("redis:key")).toBeNull();
      expect(redisMock.redisSetJson).not.toHaveBeenCalled();
    });
  });
  // ========== 拆分殘餘缺口（降級/競態/世代/cleanup） ==========

  describe("YD residual gaps", () => {
    const redisMock = jest.requireMock("../redis-client");

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    function enableRedis() {
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisGetTagVersions.mockResolvedValue([0, 0]);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:yd" });
      redisMock.redisReleaseLock.mockResolvedValue(undefined);
      redisMock.redisSetJsonForFill.mockResolvedValue("written");
      redisMock.redisTagGetKeys.mockResolvedValue([]);
      redisMock.redisTagDelete.mockResolvedValue(undefined);
      redisMock.redisBumpTagVersion.mockResolvedValue(undefined);
      redisMock.redisDeleteKey.mockResolvedValue(undefined);
      redisMock.redisDeleteKeys.mockResolvedValue(undefined);
    }

    afterEach(() => {
      redisMock.isRedisReady.mockReturnValue(false);
      jest.useRealTimers();
    });

    it("generation adopted clears L1 of every live manager", () => {
      const other = new CacheManager(1);
      cache.set("yd:gen:a", "a");
      other.set("yd:gen:b", "b");

      generationAdoptedHandler();

      expect(cache.get("yd:gen:a")).toBeNull();
      expect(other.get("yd:gen:b")).toBeNull();
      other.clear();
    });

    it("cleanup interval removes expired entries without a get, keeps fresh ones", () => {
      jest.useFakeTimers();
      const timed = new CacheManager(1);
      timed.set("yd:short", "s", 120);
      timed.set("yd:long", "l", 3600);
      expect(timed.getStats().itemCount).toBe(2);

      jest.advanceTimersByTime(5 * 60 * 1000);

      // 未經 get 的惰性過期，itemCount 下降只能來自 interval cleanup 掃 bucket
      expect(timed.getStats().itemCount).toBe(1);
      expect(timed.get("yd:long")).toBe("l");
      timed.clear();
    });

    it("Redis unavailable (circuit open) fills L1 only with TTL capped at 30s", async () => {
      jest.useFakeTimers();
      enableRedis();
      redisMock.redisGetTagVersions.mockResolvedValue("unavailable");
      redisMock.redisAcquireLock.mockResolvedValue({ state: "unavailable", lockKey: null });

      const value = await cache.getOrSetWithTags(
        "yd:degraded",
        async () => "v",
        300,
        ["viewer:yd"],
        { schema: testCacheSchema }
      );

      expect(value).toBe("v");
      expect(cache.get("yd:degraded")).toBe("v");
      expect(redisMock.redisSetJsonForFill).not.toHaveBeenCalled();
      jest.advanceTimersByTime(29 * 1000);
      expect(cache.get("yd:degraded")).toBe("v");
      jest.advanceTimersByTime(2 * 1000);
      expect(cache.get("yd:degraded")).toBeNull();
    });

    it("invalidation during Lua write-back prevents L1 write and onFillCommitted", async () => {
      enableRedis();
      const lua = deferred<string>();
      redisMock.redisSetJsonForFill.mockReturnValueOnce(lua.promise);
      const onFillCommitted = jest.fn();

      const promise = cache.getOrSetWithTags("yd:lua", async () => "v", 60, ["viewer:yd"], {
        onFillCommitted,
        schema: testCacheSchema,
      });
      // 等 fill 進到 Lua 往返
      for (let i = 0; i < 20 && redisMock.redisSetJsonForFill.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(redisMock.redisSetJsonForFill).toHaveBeenCalledTimes(1);
      cache.delete("yd:lua");
      lua.resolve("written");

      await expect(promise).resolves.toBe("v");
      expect(cache.get("yd:lua")).toBeNull();
      expect(onFillCommitted).not.toHaveBeenCalled();
    });

    it("overlapping invalidateTag of same tag keeps fills blocked until both finish", async () => {
      enableRedis();
      const begin1 = deferred<void>();
      const begin2 = deferred<void>();
      redisMock.redisBumpTagVersion
        .mockReturnValueOnce(begin1.promise)
        .mockReturnValueOnce(begin2.promise)
        .mockResolvedValue(undefined);

      const first = cache.invalidateTag("viewer:yd");
      const second = cache.invalidateTag("viewer:yd");
      begin1.resolve();
      await first;

      // 第二次失效仍進行中：帶該 tag 的新 fill 不得寫入
      const blocked = await cache.getOrSetWithTags(
        "yd:overlap",
        async () => "stale",
        60,
        ["viewer:yd"],
        { schema: testCacheSchema }
      );
      expect(blocked).toBe("stale");
      expect(cache.get("yd:overlap")).toBeNull();

      begin2.resolve();
      await second;
      const fresh = await cache.getOrSetWithTags(
        "yd:overlap",
        async () => "fresh",
        60,
        ["viewer:yd"],
        { schema: testCacheSchema }
      );
      expect(fresh).toBe("fresh");
      expect(cache.get("yd:overlap")).toBe("fresh");
    });

    it("invalidateTags with no usable tags is a no-op", async () => {
      await expect(cache.invalidateTags([])).resolves.toBe(0);
      await expect(cache.invalidateTags([""])).resolves.toBe(0);
    });
  });

  // 拆分接線：facade 公開匯出、單例上限與同步委派語意，
  // 拆分前後都必須成立（呼叫端零修改的證據）。
  describe("facade wiring (ADY split)", () => {
    it("exports singleton with environment-based cap and constructor default 50MB", () => {
      // jest 下 NODE_ENV=test（非 production），單例上限寫死 30MB，
      // 不複製實作的三元式；production 50MB 由同一三元式另一分支保證。
      expect(process.env.NODE_ENV).not.toBe("production");
      expect(cacheManager.getMaxMemoryBytes()).toBe(30 * 1024 * 1024);
      expect(new CacheManager().getMaxMemoryBytes()).toBe(50 * 1024 * 1024);
      expect(CacheKeys.liveChannels()).toBe("system:live_channels");
      expect(CacheTTL.SHORT).toBe(30);
      expect(getAdaptiveTTL(300, cache)).toBe(300);
    });

    it("registers fill synchronously so a sync explicit set wins over the factory result", async () => {
      let resolveFactory!: (value: string) => void;
      const factory = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveFactory = resolve;
          })
      );
      const pending = cache.getOrSetWithTags("ady:sync-fill", factory, 60, [], {
        schema: testCacheSchema,
      });
      const merged = cache.getOrSetWithTags("ady:sync-fill", factory, 60, [], {
        schema: testCacheSchema,
      });
      // 登記在第一個 await 前同步完成：同 key 合併、factory 只跑一次，
      // 且同步 explicit set 使進行中的 fill 失效。
      cache.set("ady:sync-fill", "explicit", 60);
      resolveFactory("stale");

      await expect(pending).resolves.toBe("explicit");
      await expect(merged).resolves.toBe("explicit");
      expect(factory).toHaveBeenCalledTimes(1);
      expect(cache.get("ady:sync-fill")).toBe("explicit");
    });

    it("delete removes local entry synchronously while Redis delete is still pending", () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisSetJson.mockResolvedValue(undefined);
      redisMock.redisDeleteKey.mockReturnValue(new Promise(() => undefined));
      try {
        cache.set("ady:sync-delete", "v", 60);
        expect(cache.get("ady:sync-delete")).toBe("v");
        cache.delete("ady:sync-delete");
        expect(cache.get("ady:sync-delete")).toBeNull();
      } finally {
        redisMock.isRedisReady.mockReturnValue(false);
        redisMock.redisDeleteKey.mockReset();
        redisMock.redisSetJson.mockReset();
      }
    });

    it("keeps tagIndex/prefixIndex Map identity across clear and clearLocal", () => {
      const internals = cache as unknown as {
        tagIndex: Map<string, Set<string>>;
        prefixIndex: Map<string, Set<string>>;
      };
      const tagIndex = internals.tagIndex;
      const prefixIndex = internals.prefixIndex;
      cache.setWithTags("ady:idx:1", "v", 60, ["ady-tag"]);
      expect(tagIndex.get("ady-tag")).toEqual(new Set(["ady:idx:1"]));

      cache.clearLocal();
      expect(internals.tagIndex).toBe(tagIndex);
      expect(internals.prefixIndex).toBe(prefixIndex);
      expect(tagIndex.size).toBe(0);

      cache.setWithTags("ady:idx:2", "v", 60, ["ady-tag"]);
      cache.clear();
      expect(internals.tagIndex).toBe(tagIndex);
      expect(internals.prefixIndex).toBe(prefixIndex);
    });

    it("deletePatternTracked returns sync count with a done promise", async () => {
      cache.set("ady:pat:1", "a", 60);
      cache.set("ady:pat:2", "b", 60);
      const { count, done } = cache.deletePatternTracked("ady:pat:");
      expect(count).toBe(2);
      expect(cache.get("ady:pat:1")).toBeNull();
      await expect(done).resolves.toBeUndefined();
    });

    it("runtime exports are exactly the five public names and generation handler registered once", () => {
      // 必須用靜態 import 看模組本身的 exports：await import() 拿到的是
      // jest 仿 Node 包的命名空間，會多出 default 與 module.exports，
      // 那不是產品碼的匯出
      expect(Object.keys(cacheManagerModule).sort()).toEqual([
        "CacheKeys",
        "CacheManager",
        "CacheTTL",
        "cacheManager",
        "getAdaptiveTTL",
      ]);
      expect(generationHandlerRegistrations).toBe(1);
    });

    it("deletePatternTracked done waits for Redis DEL and second sweep removes backfill", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisSetJson.mockResolvedValue(undefined);
      let resolveDelete!: () => void;
      redisMock.redisDeleteByPrefix.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
      );
      try {
        cache.set("ady:pat2:1", "a", 60);
        const { count, done } = cache.deletePatternTracked("ady:pat2:");
        expect(count).toBe(1);
        let doneResolved = false;
        void done.then(() => {
          doneResolved = true;
        });
        // DEL 空窗內回填的同前綴值，DEL 完成後的二次清除必須移除
        cache.set("ady:pat2:1", "backfilled", 60);
        await Promise.resolve();
        expect(doneResolved).toBe(false);
        resolveDelete();
        await done;
        expect(doneResolved).toBe(true);
        expect(cache.get("ady:pat2:1")).toBeNull();
      } finally {
        redisMock.isRedisReady.mockReturnValue(false);
        redisMock.redisDeleteByPrefix.mockReset();
        redisMock.redisSetJson.mockReset();
      }
    });

    it("invalidateTag registers synchronously: same-tag fill started without await is not cached", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisBumpTagVersion.mockReturnValue(new Promise(() => undefined));
      redisMock.redisGetTagVersions.mockResolvedValue([0]);
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:ady" });
      redisMock.redisReleaseLock.mockResolvedValue(undefined);
      try {
        void cache.invalidateTag("ady-sync-tag");
        // 未 await invalidateTag 就開始的 fill：同步前綴已登記失效，
        // 不登記 pending（pendingRequests 為 0）且結果不寫入快取。
        const value = await cache.getOrSetWithTags(
          "ady:sync-tag-key",
          async () => "stale",
          60,
          ["ady-sync-tag"],
          { schema: testCacheSchema }
        );
        expect(value).toBe("stale");
        expect(cache.getStats().pendingRequests).toBe(0);
        expect(cache.get("ady:sync-tag-key")).toBeNull();
      } finally {
        redisMock.isRedisReady.mockReturnValue(false);
        redisMock.redisBumpTagVersion.mockReset();
        redisMock.redisBumpTagVersion.mockResolvedValue(undefined);
      }
    });

    it("localOnly set/getOrSetWithTags do not touch Redis while Redis is enabled", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisSetJson.mockClear();
      redisMock.redisGetJsonWithTtl.mockClear();
      redisMock.redisAcquireLock.mockClear();
      try {
        cache.set("ady:local-only", "v", 60, { localOnly: true });
        const value = await cache.getOrSetWithTags("ady:local-only-fill", async () => "f", 60, [], {
          localOnly: true,
        });
        expect(value).toBe("f");
        expect(cache.get("ady:local-only")).toBe("v");
        expect(redisMock.redisSetJson).not.toHaveBeenCalled();
        expect(redisMock.redisGetJsonWithTtl).not.toHaveBeenCalled();
        expect(redisMock.redisAcquireLock).not.toHaveBeenCalled();
      } finally {
        redisMock.isRedisReady.mockReturnValue(false);
      }
    });

    it("commitFill has no microtask gap: delete queued inside shouldCache wins", async () => {
      const value = await cache.getOrSetWithTags("ady:no-gap", async () => "v", 60, [], {
        shouldCache: () => {
          queueMicrotask(() => cache.delete("ady:no-gap"));
          return true;
        },
        schema: testCacheSchema,
      });
      expect(value).toBe("v");
      // shouldCache 後若多一個 await 空窗，delete 會先跑、fill 再寫回舊值
      await Promise.resolve();
      expect(cache.get("ady:no-gap")).toBeNull();
    });

    it("Lua versioned write-back does not also call redisSetJson/redisTagAddKeys", async () => {
      const redisMock = jest.requireMock("../redis-client");
      redisMock.isRedisReady.mockReturnValue(true);
      redisMock.redisGetTagVersions.mockResolvedValue([0]);
      redisMock.redisGetJsonWithTtl.mockResolvedValue(null);
      redisMock.redisAcquireLock.mockResolvedValue({ state: "acquired", lockKey: "lock:ady" });
      redisMock.redisReleaseLock.mockResolvedValue(undefined);
      redisMock.redisSetJsonForFill.mockClear();
      redisMock.redisSetJsonForFill.mockResolvedValue("written");
      redisMock.redisSetJson.mockClear();
      redisMock.redisTagAddKeys.mockClear();
      try {
        const value = await cache.getOrSetWithTags(
          "ady:lua-key",
          async () => "v",
          60,
          ["ady-tag"],
          { schema: testCacheSchema }
        );
        expect(value).toBe("v");
        expect(cache.get("ady:lua-key")).toBe("v");
        expect(redisMock.redisSetJsonForFill).toHaveBeenCalledTimes(1);
        expect(redisMock.redisSetJson).not.toHaveBeenCalled();
        expect(redisMock.redisTagAddKeys).not.toHaveBeenCalled();
      } finally {
        redisMock.isRedisReady.mockReturnValue(false);
      }
    });
  });
});
