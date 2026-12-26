/**
 * 快取共用型別與常數（自 cache-manager 拆出）。
 * 內部模組共用；公開型別 CacheSetOptions 由 cache-manager facade re-export。
 */

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  size: number; // 估計的記憶體大小（bytes）
  /** entry 自己記錄所屬 tags，removeLocal 只需處理這些 tag，不再掃全部 tagIndex。 */
  tags?: string[];
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  itemCount: number;
  memoryUsage: number;
  hitRate: number;
  pendingRequests?: number;
}

export interface CacheSetOptions<T = unknown> {
  /** 只使用本機快取，不讀寫 Redis。auth snapshot/tokenVersion 使用，避免舊值經 Redis 復活。 */
  localOnly?: boolean;
  /**
   * Redis 讀回值的 zod schema（非 localOnly 必填，型別強制二擇一）。
   * JSON.parse 後先驗證才回傳，形狀不符視為 miss 重跑 factory，
   * 不把舊版/壞形狀值當 T 往下傳。schema 須與 factory 回傳值
   * JSON 往返後的形狀一致（Date 變字串、undefined 欄位消失）。
   */
  schema?: import("zod").ZodType<T>;
  /**
   * getOrSet 系列專用。factory 結果傳入後回 false 就不寫入快取
   * （本機與 Redis 皆不寫），但仍照常回傳給呼叫者與合併中的等待者。
   * 用於部分失敗的聚合結果：回給前端可以，但不能快取 TTL 長度。
   */
  shouldCache?: (value: unknown) => boolean;
  /**
   * fill 寫回路徑完成後才呼叫（Lua version 比對通過、無 tag 的
   * Redis/等鎖路徑、或無 Redis 的本機寫入）。shouldCache 在 version
   * 比對前執行，副作用寫入（如 revenue staleKey）放這裡才不會繞過
   * 跨實例失效；version 未知 fail-closed 分支、短 TTL 降級寫入、
   * localOnly 與 Redis 命中回填不呼叫。注意：值過大被 setInternal
   * 拒絕快取時仍會呼叫（L1/Redis 皆未寫），呼叫端不可假設已快取。
   */
  onFillCommitted?: (value: unknown) => void;
  /** 內部用：Redis 命中回填 L1（與 factory 的 localOnly 區分）。 */
  redisBackfill?: boolean;
}

export interface FillToken {
  invalidated: boolean;
  tags: string[];
  // fill 開始時各 tag 的 Redis version（null = 未讀/讀取
  // 失敗，寫回時 fail-closed 不寫 Redis）。失效期間 version 被 INCR，
  // 他實例的舊 fill 寫回會被 Lua 擋下。
  tagVersions: number[] | null;
  // Redis 熔斷/未連線（unavailable）與失效進行中（null）區分
  tagVersionsUnavailable?: boolean;
}
