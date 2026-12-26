/**
 * Fill 登記表（ADY 自 cache-manager 拆出）：pending 合併、in-flight fill
 * token、進行中 tag 失效計數。完全不碰 L1 資料/索引/記憶體量，
 * 由 context（set/delete/clearLocal）、fill、invalidation 共用同一實例。
 */
import type { FillToken } from "./cache-manager.types";

export class CacheFillRegistry {
  // P1 Fix: 防止快取擊穿 (Cache Stampede) 的等待隊列
  readonly pendingPromises = new Map<string, Promise<unknown>>();
  // fill 期間若有 explicit set/delete/invalidate，舊 factory
  // 結果不得再寫回快取；pending 也要同步移除，失效後的新呼叫者不能合併到舊 fill。
  private readonly inflightFills = new Map<string, Set<FillToken>>();
  // 進行中的 invalidateTag（tag -> 計數）
  readonly activeInvalidations = new Map<string, number>();

  registerFill(key: string, tags: string[]): FillToken {
    // 失效進行中才開始的 fill，factory 可能讀到尚未清掉的內層
    // 快取舊值（巢狀快取同 tag），且外層 key 不在失效快照內、version
    // 比對也會通過（讀到 INCR1 後的新 version、寫回在 INCR2 前），
    // 已刪除資料會被寫回 Redis+L1 活到 TTL。這類 fill 只回傳值、
    // 不寫快取（token 預先標失效）。
    const token: FillToken = {
      invalidated: tags.some((tag) => (this.activeInvalidations.get(tag) ?? 0) > 0),
      tags: [...tags],
      tagVersions: null,
    };
    const bucket = this.inflightFills.get(key) || new Set<FillToken>();
    bucket.add(token);
    this.inflightFills.set(key, bucket);
    return token;
  }

  unregisterFill(key: string, token: FillToken): void {
    const bucket = this.inflightFills.get(key);
    if (!bucket) return;
    bucket.delete(token);
    if (bucket.size === 0) {
      this.inflightFills.delete(key);
    }
  }

  invalidateFillsForKey(key: string): void {
    const bucket = this.inflightFills.get(key);
    if (bucket) {
      for (const token of bucket) {
        token.invalidated = true;
      }
    }
    this.pendingPromises.delete(key);
  }

  invalidateFillsMatching(predicate: (key: string, token: FillToken) => boolean): void {
    for (const [key, bucket] of this.inflightFills.entries()) {
      let matched = false;
      for (const token of bucket) {
        if (predicate(key, token)) {
          token.invalidated = true;
          matched = true;
        }
      }
      if (matched) {
        this.pendingPromises.delete(key);
      }
    }
  }
}
