/**
 * 預定義快取鍵、TTL 與壓力自適應 TTL（自 cache-manager 拆出）。
 * 由 cache-manager facade re-export，呼叫端零修改。
 */
import { readEnv } from "../config/env-schema";

// 預定義的快取鍵生成器
export const CacheKeys = {
  // 觀眾相關
  viewerChannels: (viewerId: string) => `viewer:${viewerId}:channels`,
  viewerStats: (viewerId: string, channelId: string, days: number) =>
    `viewer:${viewerId}:channel:${channelId}:stats:${days}d`,
  viewerLifetimeStats: (viewerId: string, channelId: string) =>
    `viewer:${viewerId}:channel:${channelId}:lifetime`,

  // 頻道相關
  channelInfo: (channelId: string) => `channel:${channelId}:info`,
  channelLiveStatus: (channelId: string) => `channel:${channelId}:live`,

  // 主播收益相關（較短的 TTL）
  revenueOverview: (streamerId: string) => `revenue:${streamerId}:overview`,
  revenueSubscriptions: (streamerId: string, days: number) => `revenue:${streamerId}:subs:${days}d`,
  revenueBits: (streamerId: string, days: number) => `revenue:${streamerId}:bits:${days}d`,
  revenueTopSupporters: (streamerId: string, limit: number, days: number) =>
    `revenue:${streamerId}:top-supporters:${limit}:${days}d`,

  // 系統快取
  liveChannels: () => "system:live_channels",
  monitoredChannels: () => "system:monitored_channels",
};

// 預定義的 TTL（秒）- 小 heap 部署（Dockerfile --max-old-space-size=460）的短 TTL 取向
export const CacheTTL = {
  SHORT: 30, // 30 秒 - 即時資料
  MEDIUM: 180, // 3 分鐘 - 一般資料
  LONG: 600, // 10 分鐘 - 較穩定的資料
  VERY_LONG: 1800, // 30 分鐘 - 很少變動的資料
};

// CACHE_TTL_* 與布林改走 env-schema 寬鬆分級（非法退預設，
// 警告由 validateEnv 啟動時統一印出，不再在此逐一 warn）。
const CACHE_TTL_MEDIUM_PRESSURE_PERCENT = readEnv("CACHE_TTL_MEDIUM_PRESSURE_PERCENT");
const CACHE_TTL_HIGH_PRESSURE_PERCENT = readEnv("CACHE_TTL_HIGH_PRESSURE_PERCENT");
const CACHE_TTL_MEDIUM_FACTOR = readEnv("CACHE_TTL_MEDIUM_FACTOR");
const CACHE_TTL_HIGH_FACTOR = readEnv("CACHE_TTL_HIGH_FACTOR");
const CACHE_TTL_MIN_SECONDS = readEnv("CACHE_TTL_MIN_SECONDS");
const CACHE_ADAPTIVE_TTL_ENABLED = readEnv("CACHE_ADAPTIVE_TTL_ENABLED");

/** getAdaptiveTTL 需要的最小介面（CacheManager 結構相容，避免循環 import facade） */
export interface AdaptiveTTLCache {
  getStats(): { memoryUsage: number };
  getMaxMemoryBytes(): number;
}

/**
 * 根據快取壓力動態調整 TTL（CACHE_ADAPTIVE_TTL_ENABLED 預設停用，
 * 啟用後縮短結果不低於 CACHE_TTL_MIN_SECONDS 下限與 baseTTL 的較小者）。
 * 注意：壓力基準是 cacheManager 的容量上限（maxMemoryBytes），不是進程總記憶體。
 * 這可確保壓力計算與實際快取上限一致。
 */

export function getAdaptiveTTL(baseTTL: number, cacheManager: AdaptiveTTLCache): number {
  if (!CACHE_ADAPTIVE_TTL_ENABLED) {
    return baseTTL;
  }

  if (!Number.isFinite(baseTTL) || baseTTL <= 0) {
    return baseTTL;
  }

  const stats = cacheManager.getStats();
  const maxCacheBytes = cacheManager.getMaxMemoryBytes();
  if (!Number.isFinite(maxCacheBytes) || maxCacheBytes <= 0) {
    return baseTTL;
  }

  const cacheUsagePercent = Math.min(100, (stats.memoryUsage / maxCacheBytes) * 100);
  const minTTL = Math.min(baseTTL, CACHE_TTL_MIN_SECONDS);

  // 高快取壓力：TTL 乘上 CACHE_TTL_HIGH_FACTOR（預設 0.5）
  if (cacheUsagePercent > CACHE_TTL_HIGH_PRESSURE_PERCENT) {
    return Math.max(minTTL, Math.floor(baseTTL * CACHE_TTL_HIGH_FACTOR));
  }
  // 中等快取壓力：TTL 乘上 CACHE_TTL_MEDIUM_FACTOR（預設 0.75）
  if (cacheUsagePercent > CACHE_TTL_MEDIUM_PRESSURE_PERCENT) {
    return Math.max(minTTL, Math.floor(baseTTL * CACHE_TTL_MEDIUM_FACTOR));
  }
  // 正常情況
  return baseTTL;
}
