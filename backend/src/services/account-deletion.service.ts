/**
 * Account Deletion Service
 * 管理帳號刪除流程與匿名化
 *
 * Story 2.5: 觀眾隱私與授權控制
 */

import { prisma } from "../db/prisma";
import type { DeletionRequest } from "@prisma/client";
import { randomUUID } from "crypto";
import { logger } from "../utils/logger";
import { decryptToken } from "../utils/crypto.utils";
import { invalidateViewerAuthSnapshot } from "../modules/viewer/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../modules/viewer/viewer-message.repository";
import * as fs from "fs";

// 冷靜期天數
const COOLING_PERIOD_DAYS = 7;
const EXPIRED_DELETION_CONCURRENCY = Math.max(
  1,
  Number(process.env.ACCOUNT_DELETION_EXECUTION_CONCURRENCY || 4)
);

export interface DeletionRequestResult {
  success: boolean;
  message: string;
  deletionRequest?: DeletionRequest;
  scheduledAt?: Date;
}

export interface AnonymizationResult {
  success: boolean;
  message: string;
  deletedCounts?: {
    messages: number;
    dashboardLayouts: number;
    privacyConsent: boolean;
    tokens: number;
    dailyStats: number;
    lifetimeStats: number;
    summaries: number;
    messageAggs: number;
    follows: number;
    heartbeatDedups: number;
    exportJobs: number;
    exportFilesDeleted: number;
    streamerAnonymized: boolean;
  };
}

/**
 * 盡力向 Twitch 撤銷 token（best-effort，失敗不擋刪除）。
 * 注意：DB 裡的 token 列一定會刪掉（見 executeAnonymization），這裡只是
 * 讓 Twitch 端的 token 也失效，避免殘留在備份等處的加密 token 被拿去用。
 */
async function revokeTwitchTokensBestEffort(
  encryptedAccessTokens: string[]
): Promise<void> {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) {
    logger.warn("AccountDeletion", "TWITCH_CLIENT_ID 未設定，跳過 Twitch 端 token 撤銷");
    return;
  }

  for (const encrypted of encryptedAccessTokens) {
    try {
      const accessToken = decryptToken(encrypted);
      const response = await fetch("https://id.twitch.tv/oauth2/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, token: accessToken }),
      });
      if (!response.ok) {
        logger.warn(
          "AccountDeletion",
          `Twitch token 撤銷失敗（HTTP ${response.status}），繼續執行刪除`
        );
      }
    } catch (error) {
      // 撤銷失敗不擋刪除：DB 列刪除後 app 內已無法使用該 token
      logger.warn("AccountDeletion", "Twitch token 撤銷失敗，繼續執行刪除", error);
    }
  }
}

export class AccountDeletionService {
  /**
   * 請求刪除帳號（開始 7 天冷靜期）
   */
  async requestDeletion(viewerId: string): Promise<DeletionRequestResult> {
    // 檢查觀眾是否存在
    const viewer = await prisma.viewer.findUnique({
      where: { id: viewerId },
      select: {
        id: true,
        deletionRequest: {
          select: {
            id: true,
            viewerId: true,
            requestedAt: true,
            status: true,
            executionScheduledAt: true,
          },
        },
      },
    });

    if (!viewer) {
      return {
        success: false,
        message: "找不到觀眾記錄",
      };
    }

    // 檢查是否已有待處理的刪除請求
    if (viewer.deletionRequest) {
      if (viewer.deletionRequest.status === "pending") {
        return {
          success: false,
          message: "已有待處理的刪除請求",
          deletionRequest: viewer.deletionRequest,
          scheduledAt: viewer.deletionRequest.executionScheduledAt,
        };
      }

      // 如果之前的請求已取消，允許重新建立
      if (viewer.deletionRequest.status === "cancelled") {
        await prisma.deletionRequest.delete({
          where: { id: viewer.deletionRequest.id },
        });
      }
    }

    // 計算執行時間 (7 天後)
    const executionScheduledAt = new Date();
    executionScheduledAt.setDate(executionScheduledAt.getDate() + COOLING_PERIOD_DAYS);

    // 建立刪除請求
    const deletionRequest = await prisma.deletionRequest.create({
      data: {
        viewerId,
        executionScheduledAt,
        status: "pending",
      },
    });

    // 記錄審計日誌
    await prisma.privacyAuditLog.create({
      data: {
        viewerId,
        action: "deletion_requested",
        details: JSON.stringify({
          scheduledAt: executionScheduledAt.toISOString(),
          coolingPeriodDays: COOLING_PERIOD_DAYS,
        }),
      },
    });

    // 記錄保留日誌
    await prisma.dataRetentionLog.create({
      data: {
        viewerId,
        action: "user_delete",
        reason: "使用者請求刪除帳號",
      },
    });

    return {
      success: true,
      message: `帳號刪除請求已建立，將在 ${COOLING_PERIOD_DAYS} 天後執行`,
      deletionRequest,
      scheduledAt: executionScheduledAt,
    };
  }

  /**
   * 撤銷刪除請求（冷靜期內有效）
   */
  async cancelDeletion(viewerId: string): Promise<DeletionRequestResult> {
    const deletionRequest = await prisma.deletionRequest.findUnique({
      where: { viewerId },
    });

    if (!deletionRequest) {
      return {
        success: false,
        message: "找不到刪除請求",
      };
    }

    if (deletionRequest.status !== "pending") {
      return {
        success: false,
        message: `無法撤銷，刪除請求狀態為: ${deletionRequest.status}`,
      };
    }

    // 更新狀態為已取消
    const updated = await prisma.deletionRequest.update({
      where: { viewerId },
      data: { status: "cancelled" },
    });

    // 記錄審計日誌
    await prisma.privacyAuditLog.create({
      data: {
        viewerId,
        action: "deletion_cancelled",
        details: JSON.stringify({
          cancelledAt: new Date().toISOString(),
          originalScheduledAt: deletionRequest.executionScheduledAt.toISOString(),
        }),
      },
    });

    // 記錄保留日誌
    await prisma.dataRetentionLog.create({
      data: {
        viewerId,
        action: "user_cancel",
        reason: "使用者撤銷刪除請求",
      },
    });

    return {
      success: true,
      message: "刪除請求已撤銷",
      deletionRequest: updated,
    };
  }

  /**
   * 執行帳號匿名化
   * 這是不可逆的操作！
   *
   * 第 1 輪審查 #8：過去只刪訊息、版面、同意紀錄，留下 Twitch token、
   * 每日/終身/摘要統計、追蹤清單、heartbeat dedup、匯出工作與 ZIP 檔，
   * 且 Streamer 列（email、本名）完全沒動。以下全部處理。
   */
  async executeAnonymization(viewerId: string): Promise<AnonymizationResult> {
    const viewer = await prisma.viewer.findUnique({
      where: { id: viewerId },
      select: { id: true, isAnonymized: true, twitchUserId: true },
    });

    if (!viewer) {
      return {
        success: false,
        message: "找不到觀眾記錄",
      };
    }

    if (viewer.isAnonymized) {
      return {
        success: false,
        message: "此帳號已被匿名化",
      };
    }

    // 同一人登入時會同時建立 Streamer 與 Viewer 兩列（auth.service.ts），
    // Streamer 列留有 email、本名、頭像，必須一起匿名化（列本身保留，
    // Video/Clip/Cheer 等紀錄仍以外鍵指向它，刪列會級聯刪掉那些資料）。
    const streamer = await prisma.streamer.findUnique({
      where: { twitchUserId: viewer.twitchUserId },
      select: { id: true },
    });

    // 匯出 ZIP 的路徑：transaction 內刪 rows，commit 後才 unlink 檔案
    //（檔案 unlink 不能 rollback，順序反過來會留下孤兒檔案或誤刪）。
    const exportJobs = await prisma.exportJob.findMany({
      where: { viewerId, downloadPath: { not: null } },
      select: { id: true, downloadPath: true },
    });

    // 盡力向 Twitch 撤銷 token（失敗不擋刪除；DB 列一定會刪）。
    const tokens = await prisma.twitchToken.findMany({
      where: {
        OR: streamer
          ? [{ viewerId }, { streamerId: streamer.id }]
          : [{ viewerId }],
      },
      select: { accessToken: true },
    });
    await revokeTwitchTokensBestEffort(tokens.map((token) => token.accessToken));

    // 使用 transaction 確保資料一致性
    const anonymizedUserId = `DELETED_USER_${randomUUID().slice(0, 8)}`;

    const result = await prisma.$transaction(async (tx) => {
      // 1. 匿名化 Viewer 表；tokenVersion +1 使殘留的 JWT 立即失效；
      //    consentedAt/consentVersion 清空當縱深防禦（就算有快取殘留，
      //    consent 檢查也會擋下來）；collectionPaused 歸零。
      await tx.viewer.update({
        where: { id: viewerId },
        data: {
          twitchUserId: anonymizedUserId,
          displayName: "已刪除用戶",
          avatarUrl: null,
          isAnonymized: true,
          anonymizedAt: new Date(),
          deletedAt: new Date(),
          tokenVersion: { increment: 1 },
          consentedAt: null,
          consentVersion: null,
          collectionPaused: false,
        },
      });

      // 1b. 匿名化 Streamer 表（同一個人；twitchUserId 唯一，改成匿名 ID 後
      //     重新登入會建立新的列，不會撞 key）。
      let streamerAnonymized = false;
      if (streamer) {
        await tx.streamer.update({
          where: { id: streamer.id },
          data: {
            twitchUserId: anonymizedUserId,
            displayName: "已刪除用戶",
            avatarUrl: null,
            email: null,
          },
        });
        streamerAnonymized = true;

        // 頻道改為外部頻道（streamerId 設 null），重新登入時登入流程的
        // channel upsert 會把它接回新的 Streamer 列。
        await tx.channel.updateMany({
          where: { streamerId: streamer.id },
          data: { streamerId: null },
        });
      }

      // 2. 刪除 Twitch token。注意：登入時只建立一筆 token 列，同時帶
      //    viewerId 與 streamerId（ownerType: "streamer"），所以按 viewerId
      //    刪一定會連 streamer 的 token 一併撤銷——這是必然發生且預期的
      //    （使用者已要求刪除帳號），不是邊緣情況。
      const deletedTokens = await tx.twitchToken.deleteMany({
        where: {
          OR: streamer
            ? [{ viewerId }, { streamerId: streamer.id }]
            : [{ viewerId }],
        },
      });

      // 3. 刪除敏感詳細記錄 - 聊天訊息
      const deletedMessages = await tx.viewerChannelMessage.deleteMany({
        where: { viewerId },
      });

      // 3b. 刪除訊息日聚合（只刪原始訊息會留下統計）
      const deletedMessageAggs = await tx.viewerChannelMessageDailyAgg.deleteMany({
        where: { viewerId },
      });

      // 3c. 刪除每日 / 終身 / 摘要統計
      const deletedDailyStats = await tx.viewerChannelDailyStat.deleteMany({
        where: { viewerId },
      });
      const deletedLifetimeStats = await tx.viewerChannelLifetimeStats.deleteMany({
        where: { viewerId },
      });
      const deletedSummaries = await tx.viewerChannelSummary.deleteMany({
        where: { viewerId },
      });

      // 3d. 刪除追蹤清單（viewer 型與 streamer 型都要；舊資料可能有
      //     userType: "streamer"、userId: streamerId 的記錄）
      const deletedFollows = await tx.userFollow.deleteMany({
        where: {
          OR: streamer
            ? [
                { userId: viewerId, userType: "viewer" },
                { userId: streamer.id, userType: "streamer" },
              ]
            : [{ userId: viewerId, userType: "viewer" }],
        },
      });

      // 3e. 刪除 extension heartbeat dedup 紀錄
      const deletedHeartbeatDedups = await tx.extensionHeartbeatDedup.deleteMany({
        where: { viewerId },
      });

      // 3f. 刪除匯出工作 rows（檔案在 commit 後才 unlink）
      const deletedExportJobs = await tx.exportJob.deleteMany({
        where: { viewerId },
      });

      // 4. 刪除儀表板佈局
      const deletedLayouts = await tx.viewerDashboardLayout.deleteMany({
        where: { viewerId },
      });

      // 5. 刪除隱私同意記錄
      const deletedConsent = await tx.viewerPrivacyConsent
        .delete({
          where: { viewerId },
        })
        .catch((): null => null); // 可能不存在

      // 6. 更新刪除請求狀態
      await tx.deletionRequest
        .update({
          where: { viewerId },
          data: { status: "executed" },
        })
        .catch((): null => null); // 可能不存在

      // 7. 記錄審計日誌（稽核紀錄本身保留，不刪）
      await tx.privacyAuditLog.create({
        data: {
          viewerId,
          action: "account_deleted",
          details: JSON.stringify({
            anonymizedUserId,
            deletedMessages: deletedMessages.count,
            deletedLayouts: deletedLayouts.count,
            deletedTokens: deletedTokens.count,
            executedAt: new Date().toISOString(),
          }),
        },
      });

      return {
        messages: deletedMessages.count,
        dashboardLayouts: deletedLayouts.count,
        privacyConsent: !!deletedConsent,
        tokens: deletedTokens.count,
        dailyStats: deletedDailyStats.count,
        lifetimeStats: deletedLifetimeStats.count,
        summaries: deletedSummaries.count,
        messageAggs: deletedMessageAggs.count,
        follows: deletedFollows.count,
        heartbeatDedups: deletedHeartbeatDedups.count,
        exportJobs: deletedExportJobs.count,
        streamerAnonymized,
      };
    });

    // commit 成功後才 unlink 匯出 ZIP（失敗只 log，不影響刪除結果；
    // transaction 失敗時 rows 還在、檔案也還在，下次可重試）。
    let exportFilesDeleted = 0;
    for (const job of exportJobs) {
      if (!job.downloadPath) continue;
      try {
        await fs.promises.unlink(job.downloadPath);
        exportFilesDeleted += 1;
      } catch (error) {
        logger.error(
          "AccountDeletion",
          `刪除匯出檔案失敗（${job.downloadPath}）`,
          error
        );
      }
    }

    // 舊 twitchUserId 的快取失效：否則舊 lookup 在 TTL 內會把聊天訊息
    // 繼續寫到已匿名化的 viewer 名下（flush 時的資格過濾是最後防線）。
    viewerMessageRepository.invalidateViewerLookupCache(viewer.twitchUserId);
    invalidateViewerAuthSnapshot(viewerId, viewer.twitchUserId);

    logger.info(
      "AccountDeletion",
      `帳號 ${viewerId} 已匿名化: 刪除 ${result.messages} 則訊息, ${result.dashboardLayouts} 個佈局, ` +
        `${result.tokens} 個 token, ${result.dailyStats} 筆每日統計, ${result.follows} 筆追蹤, ` +
        `${result.exportJobs} 個匯出工作（${exportFilesDeleted} 個檔案）`
    );

    return {
      success: true,
      message: "帳號已成功匿名化",
      deletedCounts: { ...result, exportFilesDeleted },
    };
  }

  /**
   * 獲取觀眾的刪除請求狀態
   */
  async getDeletionStatus(viewerId: string): Promise<DeletionRequest | null> {
    return prisma.deletionRequest.findUnique({
      where: { viewerId },
    });
  }

  /**
   * 獲取所有待執行的刪除請求（用於 Cron Job）
   */
  async getPendingDeletions(): Promise<DeletionRequest[]> {
    const now = new Date();

    return prisma.deletionRequest.findMany({
      where: {
        status: "pending",
        executionScheduledAt: {
          lte: now,
        },
      },
    });
  }

  /**
   * 執行所有到期的刪除請求（由 Cron Job 呼叫）
   */
  async executeExpiredDeletions(): Promise<{
    processed: number;
    success: number;
    failed: number;
  }> {
    const pendingDeletions = await this.getPendingDeletions();
    let success = 0;
    let failed = 0;

    for (let i = 0; i < pendingDeletions.length; i += EXPIRED_DELETION_CONCURRENCY) {
      const batch = pendingDeletions.slice(i, i + EXPIRED_DELETION_CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map(async (deletion) => ({
          viewerId: deletion.viewerId,
          result: await this.executeAnonymization(deletion.viewerId),
        }))
      );

      for (const item of settled) {
        if (item.status === "rejected") {
          failed++;
          logger.error("AccountDeletion", "匿名化失敗 (batch rejected)", item.reason);
          continue;
        }

        if (item.value.result.success) {
          success++;
        } else {
          failed++;
          logger.error(
            "AccountDeletion",
            `匿名化失敗 (viewerId: ${item.value.viewerId}): ${item.value.result.message}`
          );
        }
      }
    }

    return {
      processed: pendingDeletions.length,
      success,
      failed,
    };
  }
}

// 匯出單例
export const accountDeletionService = new AccountDeletionService();
