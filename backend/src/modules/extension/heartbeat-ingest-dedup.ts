/**
 * Heartbeat 記憶體 dedup cache 與清理 timer
 * （ADX 拆分自 heartbeat-ingest.service，狀態由本檔自持）。
 */

import {
  HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS,
  HEARTBEAT_DEDUP_MAX_CACHE_SIZE,
  HEARTBEAT_DEDUP_TTL_MS,
} from "./heartbeat-ingest-config";

const heartbeatDedupCache = new Map<string, number>();
let heartbeatDedupCleanupTimer: NodeJS.Timeout | null = null;

export function buildHeartbeatDedupKey(
  viewerId: string,
  channelId: string,
  timestamp: string,
  duration: number
): string {
  return `${viewerId}:${channelId}:${timestamp}:${duration}`;
}

export function isDuplicateHeartbeat(dedupKey: string): boolean {
  const now = Date.now();

  const existing = heartbeatDedupCache.get(dedupKey);
  if (existing && existing > now) {
    return true;
  }

  /* istanbul ignore next - overflow guard depends on runtime cache pressure */
  if (heartbeatDedupCache.size >= HEARTBEAT_DEDUP_MAX_CACHE_SIZE) {
    cleanupExpiredHeartbeatDedupCache(now);
    if (heartbeatDedupCache.size >= HEARTBEAT_DEDUP_MAX_CACHE_SIZE) {
      const oldestKey = heartbeatDedupCache.keys().next().value;
      if (oldestKey) {
        heartbeatDedupCache.delete(oldestKey);
      }
    }
  }

  heartbeatDedupCache.set(dedupKey, now + HEARTBEAT_DEDUP_TTL_MS);
  return false;
}

function cleanupExpiredHeartbeatDedupCache(now: number = Date.now()): void {
  for (const [key, expiresAt] of heartbeatDedupCache) {
    if (expiresAt <= now) {
      heartbeatDedupCache.delete(key);
    }
  }
}

export function ensureHeartbeatDedupCleanupTimer(): void {
  if (heartbeatDedupCleanupTimer) {
    return;
  }

  heartbeatDedupCleanupTimer = setInterval(() => {
    cleanupExpiredHeartbeatDedupCache();
  }, HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS);
  heartbeatDedupCleanupTimer.unref?.();
}

/* istanbul ignore next -- test-only helper to reset module-level state between tests */
export function resetHeartbeatDedup(): void {
  if (heartbeatDedupCleanupTimer) {
    clearInterval(heartbeatDedupCleanupTimer);
    heartbeatDedupCleanupTimer = null;
  }
  heartbeatDedupCache.clear();
}
