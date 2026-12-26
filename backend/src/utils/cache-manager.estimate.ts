/**
 * 快取 entry 大小估算（ADY 自 cache-manager 拆出）：純函式、無狀態。
 */
const ESTIMATE_MAX_DEPTH = 3;
const ESTIMATE_MAX_ITEMS = 40;

/**
 * 估算物件大小（bytes）
 * 使用低成本分層估算策略，避免 JSON.stringify 造成高 CPU 開銷
 */
export function estimateSize(value: unknown): number {
  return estimateSizeInternal(value, 0, new WeakSet<object>());
}

function estimateSizeInternal(value: unknown, depth: number, seen: WeakSet<object>): number {
  if (value === null || value === undefined) return 16;

  const valueType = typeof value;
  if (valueType === "boolean") return 16;
  if (valueType === "number") return 16;
  if (valueType === "bigint") return 16;
  if (valueType === "string") return 40 + (value as string).length * 2;
  if (valueType === "symbol" || valueType === "function") return 32;

  if (depth >= ESTIMATE_MAX_DEPTH) {
    return 256;
  }

  if (!(value instanceof Object)) {
    return 64;
  }

  if (seen.has(value)) {
    return 64;
  }
  seen.add(value);

  if (value instanceof Date) {
    return 24;
  }

  if (Array.isArray(value)) {
    return estimateArraySize(value, depth, seen);
  }
  if (value instanceof Map) {
    return estimateMapSize(value, depth, seen);
  }
  if (value instanceof Set) {
    return estimateSetSize(value, depth, seen);
  }
  return estimateObjectSize(value as Record<string, unknown>, depth, seen);
}

function estimateArraySize(value: unknown[], depth: number, seen: WeakSet<object>): number {
  const sampled = value.slice(0, ESTIMATE_MAX_ITEMS);
  const sampledSize = sampled.reduce<number>(
    (acc, item) => acc + estimateSizeInternal(item, depth + 1, seen),
    32
  );
  if (value.length <= ESTIMATE_MAX_ITEMS) {
    return sampledSize;
  }
  const avg =
    sampled.length > 0 ? Math.max(Math.floor((sampledSize - 32) / sampled.length), 8) : 16;
  return sampledSize + (value.length - sampled.length) * avg;
}

function estimateMapSize(
  value: Map<unknown, unknown>,
  depth: number,
  seen: WeakSet<object>
): number {
  let size = 80;
  let counted = 0;
  for (const [key, mapValue] of value.entries()) {
    if (counted >= ESTIMATE_MAX_ITEMS) {
      size += (value.size - counted) * 64;
      break;
    }
    size += estimateSizeInternal(key, depth + 1, seen);
    size += estimateSizeInternal(mapValue, depth + 1, seen);
    counted += 1;
  }
  return size;
}

function estimateSetSize(value: Set<unknown>, depth: number, seen: WeakSet<object>): number {
  let size = 64;
  let counted = 0;
  for (const setValue of value.values()) {
    if (counted >= ESTIMATE_MAX_ITEMS) {
      size += (value.size - counted) * 48;
      break;
    }
    size += estimateSizeInternal(setValue, depth + 1, seen);
    counted += 1;
  }
  return size;
}

function estimateObjectSize(
  value: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>
): number {
  const entries = Object.entries(value);
  let size = 64;
  const sampledEntries = entries.slice(0, ESTIMATE_MAX_ITEMS);
  for (const [key, nestedValue] of sampledEntries) {
    size += 40 + key.length * 2;
    size += estimateSizeInternal(nestedValue, depth + 1, seen);
  }
  if (entries.length > ESTIMATE_MAX_ITEMS) {
    const sampledAvg =
      sampledEntries.length > 0
        ? Math.max(Math.floor((size - 64) / sampledEntries.length), 24)
        : 24;
    size += (entries.length - sampledEntries.length) * sampledAvg;
  }
  return size;
}
