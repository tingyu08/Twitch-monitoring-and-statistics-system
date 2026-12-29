import type { ViewerPrivacyConsent } from "@prisma/client";

import { prisma } from "../db/prisma";
import { cacheManager } from "../utils/cache-manager";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import { CacheTags } from "../constants";
import { readEnv } from "../config/env-schema";

// snapshot 快取 TTL（預設 60 秒）：extension token 撤銷與同意/暫停/
// 每日觀看時數開關在其他實例的生效延遲上限。requireAuth 走
// getViewerTokenVersion，固定 60 秒，不受此 env 影響。
const VIEWER_AUTH_SNAPSHOT_TTL_SECONDS = readEnv("VIEWER_AUTH_SNAPSHOT_TTL_SECONDS");

export interface ViewerAuthSnapshot {
  id: string;
  twitchUserId: string;
  tokenVersion: number;
  consentedAt: Date | null;
  consentVersion: number | null;
  isAnonymized: boolean;
  collectionPaused: boolean;
  /** 沒有設定列（null）＝開關預設全開，不可當成關閉。 */
  privacyConsent: Pick<ViewerPrivacyConsent, "collectDailyWatchTime"> | null;
}

function byIdKey(viewerId: string): string {
  return `viewer-auth:id:${viewerId}`;
}

function byTwitchIdKey(twitchUserId: string): string {
  return `viewer-auth:twitch:${twitchUserId}`;
}

/**
 * requireAuth 快取 viewer tokenVersion 所用的 key。
 * auth.middleware 與 invalidateViewerAuthSnapshot 共用，確保登出後立即失效。
 */
export function getViewerTokenVersionCacheKey(viewerId: string): string {
  return `auth:viewer:${viewerId}:token_version`;
}

const SNAPSHOT_SELECT = {
  id: true,
  twitchUserId: true,
  tokenVersion: true,
  consentedAt: true,
  consentVersion: true,
  isAnonymized: true,
  collectionPaused: true,
  privacyConsent: { select: { collectDailyWatchTime: true } },
} as const;

// auth snapshot 只用本機快取，不讀寫 Redis。Redis 寫入是
// fire-and-forget 且熔斷時可能被靜默丟棄，舊 tokenVersion 可能在 circuit
// 恢復後被讀回；localOnly 加上 CacheManager fill token 失效，才能保證
// 登出後的新請求不會合併到登出前的 fill，也不會把舊 snapshot 寫回。
export async function getViewerAuthSnapshotById(
  viewerId: string
): Promise<ViewerAuthSnapshot | null> {
  return cacheManager.getOrSetWithTags<ViewerAuthSnapshot | null>(
    byIdKey(viewerId),
    // 比照 getViewerTokenVersion，逾時包在 factory 內——
    // DB 卡死時 fill reject 清除 pending，下次呼叫重新查詢，不會
    // 合併到卡死的 fill；throw 原樣傳播，呼叫端 catch 回 500／
    // socket auth failed，不回 null 假裝未登入（null 才 401）。
    // SHORT 不可放大：socket-token 是 requireAuth 5 秒加本查詢
    // 5 秒，取 token 由 connectTimeout 10 秒把關。
    async () =>
      withTimeout(
        prisma.viewer.findUnique({
          where: { id: viewerId },
          select: SNAPSHOT_SELECT,
        }),
        API_TIMEOUT_MS.SHORT,
        "getViewerAuthSnapshotById timed out"
      ),
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS,
    [`viewer:${viewerId}`, CacheTags.VIEWER_AUTH_SNAPSHOT],
    { localOnly: true }
  );
}

export async function getViewerAuthSnapshotByTwitchUserId(
  twitchUserId: string
): Promise<ViewerAuthSnapshot | null> {
  return cacheManager.getOrSetWithTags<ViewerAuthSnapshot | null>(
    byTwitchIdKey(twitchUserId),
    // 同 ById，factory 內 SHORT 逾時防 pending 黏 key；
    // throw 不回 null（viewer-privacy 各 handler catch 回 500，
    // null 才 401，不假裝未登入）。
    async () =>
      withTimeout(
        prisma.viewer.findUnique({
          where: { twitchUserId },
          select: SNAPSHOT_SELECT,
        }),
        API_TIMEOUT_MS.SHORT,
        "getViewerAuthSnapshotByTwitchUserId timed out"
      ),
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS,
    [CacheTags.VIEWER_AUTH_SNAPSHOT],
    { localOnly: true }
  );
}

/**
 * requireAuth 專用 tokenVersion 查詢。直接查 DB 的 tokenVersion，不巢狀讀
 * snapshot（巢狀會讓兩層 TTL 相加、撤銷延遲翻倍）；numeric key 本身
 * 快取 60 秒且只存本機。
 */
export async function getViewerTokenVersion(viewerId: string): Promise<number | null> {
  // null 無法被 get() 與 miss 區分，用 -1 sentinel 負快取已刪 viewer，
  // 避免持未過期 JWT 的已刪帳號每請求打 DB
  const version = await cacheManager.getOrSetWithTags<number>(
    getViewerTokenVersionCacheKey(viewerId),
    async () => {
      // 逾時包在 factory 內（不可包在 getOrSetWithTags 外）——
      // 本查詢在 requireAuth 路徑上（含 /api/health/detailed、
      // /distributed 前置），舊版無逾時：DB 卡死時請求永不返回，
      // 且 pending promise 黏住 cache key，DB 恢復後同一 viewer
      // 仍合併到卡死的 fill。factory 內逾時使 fill reject、
      // pending 被清除，下次呼叫重新查詢；requireAuth 既有 catch
      // 回 503（OpenAPI info 已文件化的共通規則）。
      const viewer = await withTimeout(
        prisma.viewer.findUnique({
          where: { id: viewerId },
          select: { tokenVersion: true },
        }),
        API_TIMEOUT_MS.SHORT,
        "getViewerTokenVersion timed out"
      );
      return viewer?.tokenVersion ?? -1;
    },
    60,
    [`viewer:${viewerId}`, CacheTags.AUTH_TOKEN_VERSION],
    { localOnly: true }
  );
  return version === -1 ? null : version;
}

/**
 * tokenVersion 已在 DB 遞增後，同步刪除三個 auth key。
 *
 * 有了 fill token 失效，delete 已足以阻止登出前 in-flight
 * 的舊 snapshot/tokenVersion 寫回，不再需要把新 snapshot 寫入快取；只刪不寫
 * 也避免 refresh 的 DB 讀取與 consent/pause 更新交錯時把舊欄位寫回快取、活滿整個 TTL。
 * 呼叫端必須在 DB 寫入完成後、回應送出前呼叫，並傳入所有相關 twitchUserId
 *（刪帳號時包含舊 ID 與匿名化 ID）。
 */
export function refreshViewerAuthSnapshot(viewerId: string, twitchUserIds: string[] = []): void {
  cacheManager.delete(byIdKey(viewerId));
  cacheManager.delete(getViewerTokenVersionCacheKey(viewerId));
  for (const twitchUserId of new Set(twitchUserIds.filter(Boolean))) {
    cacheManager.delete(byTwitchIdKey(twitchUserId));
  }
}

export function invalidateViewerAuthSnapshot(viewerId?: string, twitchUserId?: string): void {
  if (viewerId) {
    cacheManager.delete(byIdKey(viewerId));
    cacheManager.delete(getViewerTokenVersionCacheKey(viewerId));
  }

  if (twitchUserId) {
    cacheManager.delete(byTwitchIdKey(twitchUserId));
  }
}
