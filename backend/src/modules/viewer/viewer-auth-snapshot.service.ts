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

export function invalidateViewerAuthSnapshot(viewerId?: string, twitchUserId?: string): void {
  if (viewerId) {
    cacheManager.delete(byIdKey(viewerId));
    cacheManager.delete(getViewerTokenVersionCacheKey(viewerId));
  }

  if (twitchUserId) {
    cacheManager.delete(byTwitchIdKey(twitchUserId));
  }
}
