/**
 * AEK（rescore-2 #14）：有限並行 map，結果以 allSettled 形式回傳且
 * 順序與輸入一致。失敗語意由呼叫端決定（重拋、計數 log 或降級），
 * helper 本身不吞也不拋。分塊屏障（每塊等最慢者）對快取失效這類
 * 均勻短操作足夠，且不需額外相依。
 */
export async function mapBoundedParallelSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = [];
  const width = Math.max(1, Math.floor(concurrency));
  for (let i = 0; i < items.length; i += width) {
    const chunk = items.slice(i, i + width);
    const settled = await Promise.allSettled(chunk.map((item, j) => fn(item, i + j)));
    results.push(...settled);
  }
  return results;
}

/** 快取失效並行寬度：與心跳 flush 既有每批 8 一致，避免 Redis 指令風暴。 */
export const CACHE_INVALIDATION_CONCURRENCY = 8;
