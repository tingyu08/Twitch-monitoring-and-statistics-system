/**
 * viewer 服務 facade：實作已依職責拆到同目錄模組，
 * 本檔 re-export 公開 API 與型別，呼叫端（含動態 import）零修改；
 * 內部模組不得 import 本檔（避免循環）。
 * - viewer-channel-stats.service：getChannelStats
 * - services/viewer-followed-channels.service：getFollowedChannels、warmViewerChannelsCache（auth 也用，故在 services 層）
 * - viewer-summary-refresh.service：摘要刷新/同步與節流狀態
 * - viewer-summary-read.repository：摘要讀取與來源重建
 * - viewer-summary-persistence.repository：摘要寫入
 * - viewer.types / viewer-summary.errors：型別、錯誤分類
 * recordConsent 直接留在本檔：既有測試以 jest.spyOn 掛在模組匯出上，
 * re-export 的 getter 不可重設、spyOn 會失敗。
 */
import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { CacheKeys } from "../../constants";
import { PrivacyAuditAction } from "../../types/db-values";
import { invalidateViewerAuthSnapshot } from "../../services/viewer-auth-snapshot.service";

export { getChannelStats } from "./viewer-channel-stats.service";
export {
  getFollowedChannels,
  warmViewerChannelsCache,
  MAX_FOLLOWED_CHANNELS_RETURNED,
} from "../../services/viewer-followed-channels.service";
export type { FollowedChannelsOptions } from "../../services/viewer-followed-channels.service";
export {
  refreshViewerChannelSummaryForViewer,
  resetSummarySyncThrottleForTests,
  syncSummaryStatsFromLifetime,
} from "../../services/viewer-summary-refresh.service";
export type {
  FollowedChannel,
  ViewerChannelInfo,
  ViewerChannelStatsResponse,
  ViewerChannelStatsSummary,
  ViewerDailyStat,
} from "./viewer.types";

/**
 * 記錄觀看者同意條款
 */
export async function recordConsent(viewerId: string, version: number = 1) {
  // 同意與稽核同 tx
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.viewer.update({
      where: { id: viewerId },
      data: { consentedAt: new Date(), consentVersion: version },
    });
    await tx.privacyAuditLog.create({
      data: {
        viewerId,
        action: PrivacyAuditAction.CONSENT_RECORDED,
        details: JSON.stringify({ consentVersion: version }),
      },
    });
    return row;
  });
  // getMe 讀 auth snapshot 快取，不失效會回舊的 consentedAt
  invalidateViewerAuthSnapshot(viewerId, updated.twitchUserId);
  // 未同意者的訊息 lookup sentinel 拉長到 10 分鐘，同意後
  // 要立刻失效，否則同意後 10 分鐘內的訊息都被丟掉。直接刪 key（格式集中在
  // constants.CacheKeys.viewerLookup），與 auth.service 相同，
  // 不 import repository 以免拉進訊息管線的依賴。
  cacheManager.delete(CacheKeys.viewerLookup(updated.twitchUserId));
  return updated;
}
