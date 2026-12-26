/**
 * 記憶體快取管理器（facade）
 *
 * 輕量級快取系統（本機 L1 + Redis L2）
 * - 近似 LRU 策略自動清除舊資料（Map 插入序淘汰，get 時提升為最近使用；
 *   set 覆寫既有 key 不提升順序，覆寫時若自身先被淘汰則重新插到尾端、
 *   且舊 tags 不再沿用）
 * - 記憶體限制保護（建構預設 50MB；單例 production 50MB、非 production 30MB）
 * - TTL 支援
 *
 * 拆分：實作依職責分至同目錄模組，本檔為薄 facade，
 * 公開 API 與行為不變、呼叫端零修改；內部模組不得 import 本檔（避免循環）。
 * - cache-manager.context：共享狀態與本機原語（L1/索引/統計/fill 登記）
 * - cache-manager.fill：getOrSetWithTags 防擊穿與 tag version 寫回
 * - cache-manager.fill-registry：pending/in-flight fill 與失效計數登記表
 * - cache-manager.invalidation：delete/clear/pattern/tag 失效
 * - cache-manager.estimate：entry 大小估算純函式
 * - cache-manager.keys：CacheKeys/CacheTTL/getAdaptiveTTL
 * - cache-manager.types：共用型別與常數
 */
import { CacheManagerContext } from "./cache-manager.context";
import { CacheFillCoordinator } from "./cache-manager.fill";
import { CacheFillRegistry } from "./cache-manager.fill-registry";
import { CacheInvalidator } from "./cache-manager.invalidation";
import type { CacheSetOptions, CacheStats } from "./cache-manager.types";
import { setOnCacheGenerationAdopted } from "./redis-client";

export { CacheKeys, CacheTTL, getAdaptiveTTL } from "./cache-manager.keys";
export type { CacheSetOptions } from "./cache-manager.types";

// 世代被推進時清掉所有本機 L1，避免讀回舊值（他實例 bump 後本機 adopt、
// 或本程序自己 INCR/adopt 都會觸發；handler 只有一個槽位，勿重複註冊）
const liveCacheManagers = new Set<CacheManager>();
setOnCacheGenerationAdopted(() => {
  for (const manager of liveCacheManagers) manager.clearLocal();
});

export class CacheManager {
  private readonly ctx: CacheManagerContext;
  private readonly fill: CacheFillCoordinator;
  private readonly invalidator: CacheInvalidator;

  constructor(maxMemoryMB: number = 50) {
    const registry = new CacheFillRegistry();
    this.ctx = new CacheManagerContext(registry, maxMemoryMB);
    this.fill = new CacheFillCoordinator(this.ctx, registry);
    this.invalidator = new CacheInvalidator(this.ctx, registry);
    liveCacheManagers.add(this);
  }

  // 既有測試直接讀 private tagIndex/prefixIndex 並呼叫 cleanup()：
  // 回傳 ctx 的同一 Map（身分跨 clear 不變），行為與拆分前相同。
  private get tagIndex(): Map<string, Set<string>> {
    return this.ctx.tagIndex;
  }

  private get prefixIndex(): Map<string, Set<string>> {
    return this.ctx.prefixIndex;
  }

  private cleanup(maxScanEntries?: number): void {
    this.ctx.cleanup(maxScanEntries);
  }

  set<T>(key: string, value: T, ttlSeconds: number = 300, options: CacheSetOptions = {}): void {
    this.ctx.set(key, value, ttlSeconds, options);
  }

  setWithTags<T>(
    key: string,
    value: T,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): void {
    this.ctx.setWithTags(key, value, ttlSeconds, tags, options);
  }

  get<T>(key: string): T | null {
    return this.ctx.get<T>(key);
  }

  getKeyEpoch(key: string): number {
    return this.ctx.getKeyEpoch(key);
  }

  delete(key: string): void {
    this.invalidator.delete(key);
  }

  clear(): void {
    this.invalidator.clear();
  }

  clearLocal(): string[] {
    return this.ctx.clearLocal();
  }

  deletePattern(pattern: string): number {
    return this.invalidator.deletePattern(pattern);
  }

  deletePatternTracked(pattern: string, localOnly = false): { count: number; done: Promise<void> } {
    return this.invalidator.deletePatternTracked(pattern, localOnly);
  }

  deleteRevenueCache(streamerId: string): Promise<void> {
    return this.invalidator.deleteRevenueCache(streamerId);
  }

  // 無 tag 版 getOrSet 正式碼零呼叫端已刪，統一走
  // getOrSetWithTags（tags 預設 []）。不加 async 包裝：同步登記
  // 語意在 fill 內完成，直接回傳其 promise。
  // 非 localOnly 會讀 Redis，必須帶 schema 驗證讀回值；
  // localOnly 只碰本機 L1（同程序寫入，型別可信）免 schema。
  getOrSetWithTags<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions<T> & { schema: import("zod").ZodType<T> }
  ): Promise<T>;
  getOrSetWithTags<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions<T> & { localOnly: true }
  ): Promise<T>;
  getOrSetWithTags<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions<T> = {}
  ): Promise<T> {
    return this.fill.getOrSetWithTags(key, factory, ttlSeconds, tags, options);
  }

  invalidateTag(tag: string): Promise<number> {
    return this.invalidator.invalidateTag(tag);
  }

  invalidateTags(tags: string[]): Promise<number> {
    return this.invalidator.invalidateTags(tags);
  }

  getStats(): CacheStats {
    return this.ctx.getStats();
  }

  getMaxMemoryBytes(): number {
    return this.ctx.getMaxMemoryBytes();
  }

  resetStats(): void {
    this.ctx.resetStats();
  }
}

// 導出單例：production 50MB、非 production（含 test、未設）30MB
export const cacheManager = new CacheManager(process.env.NODE_ENV === "production" ? 50 : 30);
