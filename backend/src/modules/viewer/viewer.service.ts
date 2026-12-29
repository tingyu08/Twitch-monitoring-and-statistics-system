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
import { CURRENT_CONSENT_VERSION } from "../../services/privacy-consent.service";
import type { Prisma } from "@prisma/client";
import { omitUndefined } from "../../utils/omit-undefined";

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
export async function recordConsent(
  viewerId: string,
  audit: { ipAddress?: string; userAgent?: string } = {}
) {
  // 版本一律由伺服器寫現行值，不存 client 送來的值：存了過大
  // 版本，未來升版時此人永遠不會被重新徵求同意。
  const version = CURRENT_CONSENT_VERSION;
  const updated = await prisma.$transaction(async (tx) => {
    const before = await tx.viewer.findUnique({
      where: { id: viewerId },
      select: { consentVersion: true, privacyConsent: true },
    });
    // 已是現行版同意者重按同意頁不推進 consentedAt：它是收集
    // 界線，推進會讓心跳拒收起點早於新界線的在途區段，聊天
    // 推算也會少算重按後首段的回推（至多約 5 分鐘）。只認
    // 版本恰等於現行版且已有時刻者保留；舊版（登入自動寫入）
    // 或過大版本都重新寫入，避免把
    // 舊時刻配上現行版冒充明確同意。條件式寫入在等鎖後重評
    // 條件，刪帳先完成時不會把同意時刻寫回匿名列。
    await tx.viewer.updateMany({
      where: {
        id: viewerId,
        isAnonymized: false,
        OR: [{ consentedAt: null }, { consentVersion: null }, { consentVersion: { not: version } }],
      },
      data: { consentedAt: new Date(), consentVersion: version },
    });
    const row = await tx.viewer.findUniqueOrThrow({ where: { id: viewerId } });
    // 同意當下的十項設定一併進稽核，事後可還原同意範圍；
    // 設定列的 consentGivenAt/版本同步到保留或新寫的同意時刻，
    // 避免匯出自相矛盾。匿名列無同意時刻時不回填設定列。
    if (before?.privacyConsent && row.consentedAt) {
      await tx.viewerPrivacyConsent.update({
        where: { viewerId },
        data: { consentVersion: "v2.0", consentGivenAt: row.consentedAt },
      });
    }
    await tx.privacyAuditLog.create({
      data: omitUndefined<Prisma.PrivacyAuditLogUncheckedCreateInput>({
        viewerId,
        action: PrivacyAuditAction.CONSENT_RECORDED,
        details: JSON.stringify({
          consentVersion: version,
          previousConsentVersion: before?.consentVersion ?? null,
          settings: before?.privacyConsent
            ? Object.fromEntries(
                Object.entries(before.privacyConsent).filter(([k]) => k.startsWith("collect"))
              )
            : null,
        }),
        ipAddress: audit.ipAddress,
        userAgent: audit.userAgent,
      }),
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
