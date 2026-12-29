/**
 * Viewer Privacy Service
 * 同意設定/接受/暫停收集的「設定＋稽核同 tx」交易與資料統計查詢，
 * 自 viewer-privacy.controller 移出。不併入 privacyConsentService：
 * 既有測試整支 mock 它，新方法會是 undefined。IP/User-Agent 由 controller 傳入。
 * exportJob 狀態轉移歸 dataExportService（領域寫入者集中處），不在此。
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import {
  CURRENT_CONSENT_VERSION,
  DEFAULT_COLLECT_SETTINGS,
  privacyConsentService,
  type PrivacySettingsUpdate,
} from "../../services/privacy-consent.service";
import { AccountType, PrivacyAuditAction } from "../../types/db-values";
import { omitUndefined } from "../../utils/omit-undefined";

// tx 內撞 P2002 後整個 tx 中止，方法內後備無效；重跑整個 tx 一次
async function runConsentTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(fn);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
    return prisma.$transaction(fn);
  }
}

export interface AuditContext {
  ipAddress: string | undefined;
  userAgent: string | undefined;
}

/** 更新細粒度同意設定與稽核同 tx，避免已生效卻回 500 且無稽核。 */
export async function updateConsentWithAudit(
  viewerId: string,
  settings: PrivacySettingsUpdate,
  audit: AuditContext
) {
  return runConsentTx(async (tx) => {
    // 只改開關不寫同意：未同意者關掉一項不等於同意其餘項目。
    // 明確同意由接受全部或同意確認端點寫入。
    const consent = await privacyConsentService.updateConsent(viewerId, settings, tx);
    await tx.privacyAuditLog.create({
      data: omitUndefined<Prisma.PrivacyAuditLogUncheckedCreateInput>({
        viewerId,
        action: PrivacyAuditAction.CONSENT_UPDATED,
        details: JSON.stringify({ updatedFields: Object.keys(settings), newValues: settings }),
        ipAddress: audit.ipAddress,
        userAgent: audit.userAgent,
      }),
    });
    return consent;
  });
}

/** 同意記錄、viewer 時間與稽核同 tx。 */
export async function acceptAllConsentWithAudit(viewerId: string, audit: AuditContext) {
  return runConsentTx(async (tx) => {
    // 先寫 viewer 列再碰設定列，鎖序與同意頁、刪帳一致，避免
    // 並行時互等。已是現行版同意者重按接受全部不推進
    // consentedAt（收集界線，推進會拒收在途心跳、少算重按後
    // 首段的聊天回推）；舊版或過大版本才重新寫入，條件式
    // 寫入等鎖後重評條件，刪帳先完成時不寫回匿名列。
    await tx.viewer.updateMany({
      where: {
        id: viewerId,
        isAnonymized: false,
        OR: [
          { consentedAt: null },
          { consentVersion: null },
          { consentVersion: { not: CURRENT_CONSENT_VERSION } },
        ],
      },
      data: { consentedAt: new Date(), consentVersion: CURRENT_CONSENT_VERSION },
    });
    const viewer = await tx.viewer.findUniqueOrThrow({
      where: { id: viewerId },
      select: { consentedAt: true },
    });
    // consentGivenAt 是同意時刻，與 viewer 列同步（保留或新寫）；
    // 設定變更時刻由稽核列記錄。匿名列無同意時刻時退回現在，
    // 該列已無同意語意、只剩設定列形狀要維持。
    const consentGivenAt = viewer.consentedAt ?? new Date();
    // 每日開關原本為關時先蓋章重開界線（同 updateConsent 的條件
    // 蓋章），否則接受全部重開後，關閉期間訊息會被重算補進。
    await tx.viewerPrivacyConsent.updateMany({
      where: { viewerId, collectDailyWatchTime: false },
      data: { dailyWatchTimeResumedAt: new Date() },
    });
    // 接受全部＝十項全開：既有自訂關閉也要覆寫，不能只建預設列。
    const created = await tx.viewerPrivacyConsent.upsert({
      where: { viewerId },
      create: {
        viewerId,
        consentVersion: "v2.0",
        consentGivenAt,
        ...DEFAULT_COLLECT_SETTINGS,
      },
      update: {
        consentVersion: "v2.0",
        consentGivenAt,
        ...DEFAULT_COLLECT_SETTINGS,
      },
    });
    await tx.privacyAuditLog.create({
      data: omitUndefined<Prisma.PrivacyAuditLogUncheckedCreateInput>({
        viewerId,
        action: PrivacyAuditAction.CONSENT_ACCEPTED,
        details: JSON.stringify({ consentVersion: created.consentVersion, acceptedAll: true }),
        ipAddress: audit.ipAddress,
        userAgent: audit.userAgent,
      }),
    });
    return created;
  });
}

/** 暫停/恢復收集：設定與稽核同 tx（含 IP/User-Agent，與隱私政策一致）。 */
export async function updateCollectionPausedWithAudit(
  viewerId: string,
  pauseCollection: boolean,
  audit: AuditContext
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // 恢復時先條件蓋章界線（只命中原本暫停的列，冪等重送恢復
    // 不推界線），心跳 flush 據此拒收暫停期間本機暫存的舊區段。
    if (!pauseCollection) {
      await tx.viewer.updateMany({
        where: { id: viewerId, collectionPaused: true },
        data: { collectionResumedAt: new Date() },
      });
    }
    await tx.viewer.update({
      where: { id: viewerId },
      data: { collectionPaused: pauseCollection },
    });
    await tx.privacyAuditLog.create({
      data: omitUndefined<Prisma.PrivacyAuditLogUncheckedCreateInput>({
        viewerId,
        action: pauseCollection
          ? PrivacyAuditAction.COLLECTION_PAUSED
          : PrivacyAuditAction.COLLECTION_RESUMED,
        details: JSON.stringify({ pauseCollection }),
        ipAddress: audit.ipAddress,
        userAgent: audit.userAgent,
      }),
    });
  });
}

export interface ViewerDataSummary {
  totalMessages: number;
  totalAggregations: number;
  channelCount: number;
  dateRange: {
    oldest: Date | null;
    newest: Date | null;
  };
}

/**
 * 資料統計。
 * 五支查詢維持循序：第一支失敗後面的不發出（短路與連線池壓力為
 * 現行行為），不改 Promise.all、不加 tx（快照一致性與平行化列
 * 殘餘）。回傳即 response shape（先例 getViewerMessageStats），
 * 日期不轉 ISO、|| null 照搬（空資料欄位不可從 JSON 消失）。
 * channelCount 是追蹤清單（userFollow、觀眾型）筆數，不是留言過
 * 的頻道數；其餘訊息查詢只涵蓋原始訊息保留期（近 90 天，
 * RAW_MESSAGE_RETENTION_DAYS），畫面標籤須標明，不另加時間過濾
 * （清除 job 未跑時實際存著的資料不可被藏起）。
 */
export async function getViewerDataSummary(viewerId: string): Promise<ViewerDataSummary> {
  const messageCount = await prisma.viewerChannelMessage.count({
    where: { viewerId },
  });

  const aggCount = await prisma.viewerChannelMessageDailyAgg.count({
    where: { viewerId },
  });

  const channelCount = await prisma.userFollow.count({
    where: { userId: viewerId, userType: AccountType.VIEWER },
  });

  const oldestMessage = await prisma.viewerChannelMessage.findFirst({
    where: { viewerId },
    orderBy: { timestamp: "asc" },
    select: { timestamp: true },
  });

  const newestMessage = await prisma.viewerChannelMessage.findFirst({
    where: { viewerId },
    orderBy: { timestamp: "desc" },
    select: { timestamp: true },
  });

  return {
    totalMessages: messageCount,
    totalAggregations: aggCount,
    channelCount,
    dateRange: {
      oldest: oldestMessage?.timestamp || null,
      newest: newestMessage?.timestamp || null,
    },
  };
}
