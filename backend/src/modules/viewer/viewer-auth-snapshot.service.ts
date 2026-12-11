import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { CacheTags } from "../../constants";

const VIEWER_AUTH_SNAPSHOT_TTL_SECONDS = Number(
  process.env.VIEWER_AUTH_SNAPSHOT_TTL_SECONDS || 600
);

export interface ViewerAuthSnapshot {
  id: string;
  twitchUserId: string;
  tokenVersion: number;
  consentedAt: Date | null;
  consentVersion: number;
  isAnonymized: boolean;
  collectionPaused: boolean;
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

function cacheSnapshot(snapshot: ViewerAuthSnapshot): void {
  // 第 5 輪審查 AP：版本不倒退。登出前讀到的舊 snapshot 若在登出失效後
  // 才寫回，舊 tokenVersion 會再活一個 TTL；本地已有較新版本就不要覆蓋。
  const existing = cacheManager.get<ViewerAuthSnapshot>(byIdKey(snapshot.id));
  if (existing && existing.tokenVersion > snapshot.tokenVersion) {
    return;
  }
  const tags = [`viewer:${snapshot.id}`, CacheTags.VIEWER_AUTH_SNAPSHOT];
  cacheManager.setWithTags(byIdKey(snapshot.id), snapshot, VIEWER_AUTH_SNAPSHOT_TTL_SECONDS, tags);
  cacheManager.setWithTags(
    byTwitchIdKey(snapshot.twitchUserId),
    snapshot,
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS,
    tags
  );
}

export async function getViewerAuthSnapshotById(
  viewerId: string
): Promise<ViewerAuthSnapshot | null> {
  const snapshot = await cacheManager.getOrSetWithTags<ViewerAuthSnapshot | null>(
    byIdKey(viewerId),
    async () =>
      prisma.viewer.findUnique({
        where: { id: viewerId },
        select: {
          id: true,
          twitchUserId: true,
          tokenVersion: true,
          consentedAt: true,
          consentVersion: true,
          isAnonymized: true,
          collectionPaused: true,
        },
      }),
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS,
    [`viewer:${viewerId}`, CacheTags.VIEWER_AUTH_SNAPSHOT]
  );

  if (!snapshot) {
    return null;
  }

  cacheSnapshot(snapshot);
  return snapshot;
}

export async function getViewerAuthSnapshotByTwitchUserId(
  twitchUserId: string
): Promise<ViewerAuthSnapshot | null> {
  const snapshot = await cacheManager.getOrSetWithTags<ViewerAuthSnapshot | null>(
    byTwitchIdKey(twitchUserId),
    async () =>
      prisma.viewer.findUnique({
        where: { twitchUserId },
        select: {
          id: true,
          twitchUserId: true,
          tokenVersion: true,
          consentedAt: true,
          consentVersion: true,
          isAnonymized: true,
          collectionPaused: true,
        },
      }),
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS,
    [CacheTags.VIEWER_AUTH_SNAPSHOT]
  );

  if (!snapshot) {
    return null;
  }

  cacheSnapshot(snapshot);
  return snapshot;
}

/**
 * 第 5 輪審查 AS：登出/刪帳號後把新 snapshot 寫進快取（不要只 delete）。
 * 只 delete 的話，登出前讀到舊 snapshot 的請求在 delete 後寫回，舊
 * tokenVersion 仍會活一個 TTL；寫入新版本後，版本不倒退保護會擋掉舊值。
 */
export async function refreshViewerAuthSnapshot(viewerId: string): Promise<void> {
  cacheManager.delete(getViewerTokenVersionCacheKey(viewerId));
  const snapshot = await prisma.viewer.findUnique({
    where: { id: viewerId },
    select: {
      id: true,
      twitchUserId: true,
      tokenVersion: true,
      consentedAt: true,
      consentVersion: true,
      isAnonymized: true,
      collectionPaused: true,
    },
  });
  if (snapshot) {
    cacheSnapshot(snapshot);
  } else {
    invalidateViewerAuthSnapshot(viewerId);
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
