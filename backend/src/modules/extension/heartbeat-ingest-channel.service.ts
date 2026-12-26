/**
 * Heartbeat channelName → channelId 快取查詢
 * （ADX 拆分自 heartbeat-ingest.service，cache 狀態由本檔自持）。
 */

import { readEnv } from "../../config/env-schema";
import { prisma } from "../../db/prisma";

const CHANNEL_ID_CACHE_TTL_MS = 5 * 60 * 1000;
const CHANNEL_ID_CACHE_MAX_SIZE = readEnv("CHANNEL_ID_CACHE_MAX_SIZE");
const channelIdCache = new Map<string, { channelId: string; expiresAt: number }>();

/**
 * 快取容量管理：先清除過期項目，若仍超出上限則驅逐最舊的 10% 項目。
 * 利用 Map 的插入順序保證（最舊的 key 在最前面）。
 */
export function evictChannelIdCache(): void {
  const now = Date.now();
  // 第一輪：清除已過期項目（O(n) 但通常能釋放足夠空間）
  for (const [k, v] of channelIdCache) {
    if (v.expiresAt <= now) {
      channelIdCache.delete(k);
    }
  }
  // 第二輪：若仍超出上限，驅逐最舊的 10%
  /* istanbul ignore next - capacity guard depends on large runtime cache pressure */
  if (channelIdCache.size >= CHANNEL_ID_CACHE_MAX_SIZE) {
    const toRemove = Math.max(1, Math.floor(CHANNEL_ID_CACHE_MAX_SIZE * 0.1));
    let removed = 0;
    for (const k of channelIdCache.keys()) {
      if (removed >= toRemove) break;
      channelIdCache.delete(k);
      removed++;
    }
  }
}

export async function getCachedChannelId(channelName: string): Promise<string | null> {
  const normalized = channelName.toLowerCase();
  const cached = channelIdCache.get(normalized);
  const now = Date.now();

  if (cached && cached.expiresAt > now) {
    return cached.channelId;
  }

  const channel = await prisma.channel.findFirst({
    where: {
      channelName: normalized,
    },
    orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // 同名舊頻道不可搶先
    select: {
      id: true,
    },
  });

  if (!channel) {
    channelIdCache.delete(normalized);
    return null;
  }

  // Evict expired or oldest entries if cache is at capacity
  /* istanbul ignore next - capacity path depends on runtime cache pressure */
  if (channelIdCache.size >= CHANNEL_ID_CACHE_MAX_SIZE) {
    evictChannelIdCache();
  }

  channelIdCache.set(normalized, {
    channelId: channel.id,
    expiresAt: now + CHANNEL_ID_CACHE_TTL_MS,
  });

  return channel.id;
}

/* istanbul ignore next -- test-only helper to reset module-level state between tests */
export function resetChannelIdCache(): void {
  channelIdCache.clear();
}
