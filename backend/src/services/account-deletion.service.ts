/**
 * Account Deletion Service
 * 管理帳號刪除流程與匿名化
 *
 * Story 2.5: 觀眾隱私與授權控制
 */

import { prisma } from "../db/prisma";
import { readEnv } from "../config/env-schema";
import { Prisma } from "@prisma/client";
import type { DeletionRequest } from "@prisma/client";
import { randomUUID } from "crypto";
import { hashLogId } from "../utils/log-hash";
import { ANONYMIZED_USER_ID_PREFIX } from "../utils/viewer-eligibility";
import { logger } from "../utils/logger";
import { revokeTwitchTokensBestEffort } from "./twitch-token-revocation";
import { refreshViewerAuthSnapshot } from "../services/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../services/viewer-message.repository";
import { webSocketGateway } from "./websocket.gateway";
import { dataExportService } from "./data-export.service";
import { cacheManager } from "../utils/cache-manager";
import { CacheTags } from "../constants";
import * as fs from "fs";
import {
  AccountType,
  ChannelSource,
  DataRetentionAction,
  DeletionRequestStatus,
  PrivacyAuditAction,
} from "../types/db-values";

// 冷靜期天數
const COOLING_PERIOD_DAYS = 7;
const EXPIRED_DELETION_CONCURRENCY = Math.max(1, readEnv("ACCOUNT_DELETION_EXECUTION_CONCURRENCY"));

class DeletionRequestNotPendingError extends Error {}

function isUniqueConstraintError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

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
    videos?: number;
    clips?: number;
    cheerEvents?: number;
    cheerDailyAggs?: number;
    anonymizedCheers?: number;
  };
}

// executeAnonymization 拆分後的階段型別。狀態一律走 ctx 傳遞，不存 this：
// executeExpiredDeletions 會在同一個單例上並行執行多筆刪帳。
// twitchUserId 是原始 id、anonymizedUserId 是匿名後 id，兩者不可混用。
interface AnonymizationContext {
  viewerId: string;
  twitchUserId: string;
  streamerId: string | null;
  anonymizedUserId: string;
  preDeletedMessages: number;
}

interface StreamerAnonymizationResult {
  streamerAnonymized: boolean;
  settingTemplates: number;
  subscriptionSnapshots: number;
  videos: number;
  clips: number;
  cheerEvents: number;
  cheerDailyAggs: number;
  deletedStreamerChannelIds: string[];
}

interface ViewerDataDeletionResult {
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
  deletedAccessTokens: string[];
  deletedExportPaths: string[];
  deletedExportJobIds: string[];
}

// 內部 counts 型別：含公開 deletedCounts 型別未宣告的 settingTemplates /
// subscriptionSnapshots（執行時一直有回傳，不可為了過編譯刪掉）。
// counts 與 token/路徑分開回傳，避免 spread 進 deletedCounts 外洩。
interface AnonymizationCounts {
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
  settingTemplates: number;
  subscriptionSnapshots: number;
  videos: number;
  clips: number;
  cheerEvents: number;
  cheerDailyAggs: number;
  anonymizedCheers: number;
  streamerAnonymized: boolean;
}

interface AnonymizationTxResult {
  counts: AnonymizationCounts;
  deletedAccessTokens: string[];
  deletedExportPaths: string[];
  deletedExportJobIds: string[];
  deletedStreamerChannelIds: string[];
}

export class AccountDeletionService {
  /**
   * 請求刪除帳號（開始 7 天冷靜期）
   */
  async requestDeletion(viewerId: string): Promise<DeletionRequestResult> {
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
            executionStartedAt: true,
          },
        },
      },
    });

    if (!viewer) {
      return { success: false, message: "找不到觀眾記錄" };
    }

    const executionScheduledAt = new Date();
    executionScheduledAt.setDate(executionScheduledAt.getDate() + COOLING_PERIOD_DAYS);

    const existingResult = (request: DeletionRequest): DeletionRequestResult =>
      request.status === DeletionRequestStatus.PENDING
        ? {
            success: false,
            message: "已有待處理的刪除請求",
            deletionRequest: request,
            scheduledAt: request.executionScheduledAt,
          }
        : {
            success: false,
            message: `無法建立刪除請求，目前狀態為: ${request.status}`,
            deletionRequest: request,
            scheduledAt: request.executionScheduledAt,
          };

    // 狀態變更與稽核同交易，稽核失敗不留已生效卻無紀錄的請求
    const recordLogs = async (
      tx: Pick<typeof prisma, "privacyAuditLog" | "dataRetentionLog">
    ): Promise<void> => {
      await tx.privacyAuditLog.create({
        data: {
          viewerId,
          action: PrivacyAuditAction.DELETION_REQUESTED,
          details: JSON.stringify({
            scheduledAt: executionScheduledAt.toISOString(),
            coolingPeriodDays: COOLING_PERIOD_DAYS,
          }),
        },
      });
      await tx.dataRetentionLog.create({
        data: {
          viewerId,
          action: DataRetentionAction.USER_DELETE,
          reason: "使用者請求刪除帳號",
        },
      });
    };

    const successResult = (request: DeletionRequest): DeletionRequestResult => {
      return {
        success: true,
        message: `帳號刪除請求已建立，將在 ${COOLING_PERIOD_DAYS} 天後執行`,
        deletionRequest: request,
        scheduledAt: executionScheduledAt,
      };
    };

    const reactivateCancelled = async (requestId: string): Promise<DeletionRequestResult> => {
      const reactivatedRequest = await prisma.$transaction(async (tx) => {
        const reactivated = await tx.deletionRequest.updateMany({
          where: { id: requestId, status: DeletionRequestStatus.CANCELLED },
          data: {
            status: DeletionRequestStatus.PENDING,
            requestedAt: new Date(),
            executionScheduledAt,
          },
        });
        if (reactivated.count !== 1) return null;
        const request = await tx.deletionRequest.findUnique({ where: { viewerId } });
        if (request) await recordLogs(tx);
        return request;
      });
      if (reactivatedRequest) return successResult(reactivatedRequest);
      const current = await prisma.deletionRequest.findUnique({ where: { viewerId } });
      return current ? existingResult(current) : { success: false, message: "找不到刪除請求" };
    };

    if (viewer.deletionRequest) {
      if (viewer.deletionRequest.status === DeletionRequestStatus.CANCELLED) {
        return reactivateCancelled(viewer.deletionRequest.id);
      }
      return existingResult(viewer.deletionRequest);
    }

    try {
      const deletionRequest = await prisma.$transaction(async (tx) => {
        const created = await tx.deletionRequest.create({
          data: { viewerId, executionScheduledAt, status: DeletionRequestStatus.PENDING },
        });
        await recordLogs(tx);
        return created;
      });
      return successResult(deletionRequest);
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const current = await prisma.deletionRequest.findUnique({ where: { viewerId } });
      if (!current) throw error;
      if (current.status === DeletionRequestStatus.CANCELLED)
        return reactivateCancelled(current.id);
      return existingResult(current);
    }
  }

  /**
   * 撤銷刪除請求（冷靜期內有效）
   */
  async cancelDeletion(viewerId: string): Promise<DeletionRequestResult> {
    const deletionRequest = await prisma.deletionRequest.findUnique({
      where: { viewerId },
    });

    if (!deletionRequest) {
      return { success: false, message: "找不到刪除請求" };
    }

    if (deletionRequest.status !== DeletionRequestStatus.PENDING) {
      return {
        success: false,
        message: `無法撤銷，刪除請求狀態為: ${deletionRequest.status}`,
      };
    }

    // conditional update 與執行端最後的 pending→executed
    // 互斥；誰先 commit 誰贏，輸的一方 count=0，不會把 executed 蓋成 cancelled。
    // 撤銷與稽核同交易
    const updated = await prisma.$transaction(async (tx) => {
      const cancelled = await tx.deletionRequest.updateMany({
        where: { viewerId, status: DeletionRequestStatus.PENDING },
        data: { status: DeletionRequestStatus.CANCELLED },
      });
      if (cancelled.count === 0) return null;
      const row = await tx.deletionRequest.findUnique({ where: { viewerId } });
      if (!row) return null;
      await tx.privacyAuditLog.create({
        data: {
          viewerId,
          action: PrivacyAuditAction.DELETION_CANCELLED,
          details: JSON.stringify({
            cancelledAt: new Date().toISOString(),
            originalScheduledAt: deletionRequest.executionScheduledAt.toISOString(),
          }),
        },
      });
      await tx.dataRetentionLog.create({
        data: { viewerId, action: DataRetentionAction.USER_CANCEL, reason: "使用者撤銷刪除請求" },
      });
      return row;
    });
    if (!updated) {
      const current = await prisma.deletionRequest.findUnique({ where: { viewerId } });
      return {
        success: false,
        message: current ? `無法撤銷，刪除請求狀態為: ${current.status}` : "找不到刪除請求",
      };
    }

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
   * 過去只刪訊息、版面、同意紀錄，留下 Twitch token、
   * 每日/終身/摘要統計、追蹤清單、heartbeat dedup、匯出工作與 ZIP 檔，
   * 且 Streamer 列（本名與 legacy email）完全沒動。以下全部處理。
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
    // Streamer 列留有本名、頭像（email 為 legacy 欄位），必須一起匿名化（列本身保留，
    // Video/Clip/Cheer 等紀錄仍以外鍵指向它，刪列會級聯刪掉那些資料）。
    const streamer = await prisma.streamer.findUnique({
      where: { twitchUserId: viewer.twitchUserId },
      select: { id: true },
    });

    // 匯出 ZIP 的路徑不在 transaction 之前讀取：9 指出，tx 外
    // 先讀清單有 race——一個在「讀清單」與「tx 刪 rows」之間完成的匯出，
    // 讀的時候 downloadPath 還是 null、不在清單裡，ZIP 會變孤兒。改在 tx
    // 內用 DELETE … RETURNING 一次拿回要刪的路徑（見 3f）。
    // Twitch token 也改在 tx 內 DELETE … RETURNING，commit
    // 後才向 Twitch 撤銷；撤銷刪除請求若勝出，tx rollback，token 完全不動。

    if (!(await this.claimDeletionRequest(viewerId))) {
      return { success: false, message: "刪除請求已撤銷或尚未到期" };
    }
    let preDeletedMessages: number;
    try {
      preDeletedMessages = await this.preDeleteMessages(viewerId);
    } catch (error) {
      await this.restorePendingClaim(viewerId);
      throw error;
    }

    // 使用 transaction 確保資料一致性
    const anonymizedUserId = `${ANONYMIZED_USER_ID_PREFIX}${randomUUID().slice(0, 8)}`;
    const ctx: AnonymizationContext = {
      viewerId,
      twitchUserId: viewer.twitchUserId,
      streamerId: streamer?.id ?? null,
      anonymizedUserId,
      preDeletedMessages,
    };

    // 6 invariant：viewer 列的 UPDATE 必須維持這個 tx 的第一條
    // 語句。寫入端（訊息 flush、heartbeat flush、watch-time upsert）都在自己
    // 的 tx 內以 FOR SHARE 鎖 viewer 列再檢查資格，與這裡的 UPDATE 互斥；
    // 若 UPDATE 不是第一條語句、刪除 tx 先拿了別的鎖，互斥保證就失效。注意
    // 這個 invariant 不依賴改了哪個欄位：改 twitchUserId（unique）拿的是
    // FOR UPDATE，改 collectionPaused 只拿 FOR NO KEY UPDATE——FOR SHARE
    // 才是讓「暫停」與「刪除」兩條路徑都正確的關鍵。
    // tx 內 DELETE … RETURNING 拿回的匯出檔案路徑，commit 後才 unlink。
    let txResult: AnonymizationTxResult;
    try {
      txResult = await prisma.$transaction((tx) => this.anonymizeInTransaction(tx, ctx), {
        // 明確 timeout/maxWait（比照 viewer-message.repository），
        // 不依賴 Prisma 預設（timeout 5s / maxWait 2s），大量訊息刪除不致被預設值中斷。
        maxWait: 6000,
        timeout: 15000,
      });
    } catch (error) {
      // tx 失敗還原 claim，隔天 cron 可重試
      await this.restorePendingClaim(viewerId);
      if (error instanceof DeletionRequestNotPendingError) {
        return { success: false, message: error.message };
      }
      throw error;
    }

    const exportFilesDeleted = await this.postCommitCleanup(ctx, txResult);

    return {
      success: true,
      message: "帳號已成功匿名化",
      // 只 spread counts：token 與匯出路徑不可進 API 回應
      deletedCounts: { ...txResult.counts, exportFilesDeleted },
    };
  }

  // claim 刪除請求（pending→executing，逾時 executing 可重新 claim）。
  private async claimDeletionRequest(viewerId: string): Promise<boolean> {
    // 先 claim 請求（pending→executing）再 tx 外分批預刪
    // 訊息，。原寫法在 15 秒 tx 內一次刪光全部訊息，重度使用者
    // 逾時整筆回滾、每天重試永遠刪不掉，且鎖 viewer 列卡住全站 flush。
    // claim 後撤銷路徑（只撤 pending）無法再搶；失敗時在 catch 還原 pending。
    const staleExecutingBefore = new Date(Date.now() - 30 * 60 * 1000);
    const claimedRequest = await prisma.deletionRequest.updateMany({
      where: {
        viewerId,
        executionScheduledAt: { lte: new Date() },
        OR: [
          { status: DeletionRequestStatus.PENDING },
          // 程序中斷殘留的 executing 逾 30 分鐘可重新 claim
          {
            status: DeletionRequestStatus.EXECUTING,
            executionStartedAt: { lt: staleExecutingBefore },
          },
          { status: DeletionRequestStatus.EXECUTING, executionStartedAt: null },
        ],
      },
      data: { status: DeletionRequestStatus.EXECUTING, executionStartedAt: new Date() },
    });
    return claimedRequest.count !== 0;
  }

  // tx 外分批預刪訊息，回傳預刪筆數。失敗由呼叫端還原 pending。
  private async preDeleteMessages(viewerId: string): Promise<number> {
    let preDeletedMessages = 0;
    // 預刪前先寫清除標記，後段失敗撤銷後重算走 GREATEST
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`
      SELECT id FROM viewers WHERE id = ${viewerId}::text FOR UPDATE
    `);
        await tx.$executeRaw(Prisma.sql`
      INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt", "createdAt")
      VALUES (gen_random_uuid()::text, ${viewerId}::text, NULL, clock_timestamp(), clock_timestamp())
    `);
      },
      { maxWait: 6000, timeout: 15000 }
    );
    for (;;) {
      const deleted = await prisma.$executeRaw(Prisma.sql`
        DELETE FROM viewer_channel_messages
        WHERE id IN (
          SELECT id FROM viewer_channel_messages
          WHERE "viewerId" = ${viewerId}::text
          LIMIT 5000
        )
      `);
      preDeletedMessages += deleted;
      if (deleted < 5000) break;
    }
    return preDeletedMessages;
  }

  // 還原 claim（executing→pending）。自己吞錯：還原失敗不可蓋掉原始錯誤。
  private async restorePendingClaim(viewerId: string): Promise<void> {
    await prisma.deletionRequest
      .updateMany({
        where: { viewerId, status: DeletionRequestStatus.EXECUTING },
        data: { status: DeletionRequestStatus.PENDING, executionStartedAt: null },
      })
      .catch((): undefined => undefined);
  }

  // 主 tx 編排。子方法一律 await、不可吞錯，任一失敗整筆 rollback。
  // viewer UPDATE 直接放在這裡的第一行，M6 invariant 一眼可見。
  private async anonymizeInTransaction(
    tx: Prisma.TransactionClient,
    ctx: AnonymizationContext
  ): Promise<AnonymizationTxResult> {
    // 1. 匿名化 Viewer 表；tokenVersion +1 使殘留的 JWT 立即失效；
    //    consentedAt/consentVersion 清空當縱深防禦（就算有快取殘留，
    //    consent 檢查也會擋下來）；collectionPaused 歸零。
    await tx.viewer.update({
      where: { id: ctx.viewerId },
      data: {
        twitchUserId: ctx.anonymizedUserId,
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

    const streamerResult = await this.anonymizeStreamer(tx, ctx);
    const anonymizedCheers = await this.anonymizeViewerCheersAndClips(tx, ctx.twitchUserId);
    const deleted = await this.deleteTokensAndViewerData(tx, ctx);
    await this.finalizeDeletionInTransaction(tx, ctx, deleted);

    return {
      counts: {
        messages: ctx.preDeletedMessages + deleted.messages,
        dashboardLayouts: deleted.dashboardLayouts,
        privacyConsent: deleted.privacyConsent,
        tokens: deleted.tokens,
        dailyStats: deleted.dailyStats,
        lifetimeStats: deleted.lifetimeStats,
        summaries: deleted.summaries,
        messageAggs: deleted.messageAggs,
        follows: deleted.follows,
        heartbeatDedups: deleted.heartbeatDedups,
        exportJobs: deleted.exportJobs,
        settingTemplates: streamerResult.settingTemplates,
        subscriptionSnapshots: streamerResult.subscriptionSnapshots,
        videos: streamerResult.videos,
        clips: streamerResult.clips,
        cheerEvents: streamerResult.cheerEvents,
        cheerDailyAggs: streamerResult.cheerDailyAggs,
        anonymizedCheers,
        streamerAnonymized: streamerResult.streamerAnonymized,
      },
      deletedAccessTokens: deleted.deletedAccessTokens,
      deletedExportPaths: deleted.deletedExportPaths,
      deletedExportJobIds: deleted.deletedExportJobIds,
      deletedStreamerChannelIds: streamerResult.deletedStreamerChannelIds,
    };
  }

  private async anonymizeStreamer(
    tx: Prisma.TransactionClient,
    ctx: AnonymizationContext
  ): Promise<StreamerAnonymizationResult> {
    // 1b. 匿名化 Streamer 表（同一個人；twitchUserId 唯一，改成匿名 ID 後
    //     重新登入會建立新的列，不會撞 key）。
    let streamerAnonymized = false;
    let deletedSettingTemplates = 0;
    let deletedSubscriptionSnapshots = 0;
    let deletedVideos = 0;
    let deletedClips = 0;
    let deletedCheerEvents = 0;
    let deletedCheerDailyAggs = 0;
    let deletedStreamerChannelIds: string[] = []; // TL
    if (ctx.streamerId) {
      await tx.streamer.update({
        where: { id: ctx.streamerId },
        data: {
          twitchUserId: ctx.anonymizedUserId,
          displayName: "已刪除用戶",
          avatarUrl: null,
        },
      });
      // AEQ #57 phase 1：email 已 @ignore 且既有值已由舊 migration 清除；
      // 刪帳仍以 raw SQL scrub，確保任何殘留值不因停讀寫而留存。
      // phase 2 刪欄同批移除此句。
      await tx.$executeRaw(Prisma.sql`
        UPDATE streamers SET email = NULL WHERE id = ${ctx.streamerId}
      `);
      streamerAnonymized = true;

      // 實況主側的個人資料（設定模板、訂閱快照）streamer 列只匿名化
      // 不刪除，不會觸發 onDelete: Cascade，必須在 tx 內明確刪除，否則刪帳後永久留存。
      deletedSettingTemplates = (
        await tx.streamerSettingTemplate.deleteMany({ where: { streamerId: ctx.streamerId } })
      ).count;
      deletedSubscriptionSnapshots = (
        await tx.subscriptionSnapshot.deleteMany({ where: { streamerId: ctx.streamerId } })
      ).count;
      // videos/clips 的 url/twitchVideoId 可反查匿名身分，
      // 且刪帳後 sync job 不再選到該 streamer、90 天清理永遠不跑，必須刪
      deletedVideos = (await tx.video.deleteMany({ where: { streamerId: ctx.streamerId } })).count;
      deletedClips = (await tx.clip.deleteMany({ where: { streamerId: ctx.streamerId } })).count;
      // cheer 明細含贊助者身分與留言、daily agg 是收益個資，
      // streamer 列只匿名化不會 cascade，必須明確刪除（同 EH/GU）
      deletedCheerEvents = (
        await tx.cheerEvent.deleteMany({ where: { streamerId: ctx.streamerId } })
      ).count;
      deletedCheerDailyAggs = (
        await tx.cheerDailyAgg.deleteMany({ where: { streamerId: ctx.streamerId } })
      ).count;

      // 頻道改為外部頻道（streamerId 設 null），重新登入時登入流程的
      // channel upsert 會把它接回新的 Streamer 列。
      // source 必須一併改 external，否則 cleanup 只處理
      // external，刪帳後頻道仍被永久監控。isMonitored 不動：有追蹤者時
      // 比照一般外部頻道繼續監控，無追蹤者由 cleanup 停用並關 session。
      // channel_daily_stats 的訂閱數是收益個資，
      // 改 external 前清掉，否則重新登入會顯示刪帳前趨勢
      const streamerChannels = await tx.channel.findMany({
        where: { streamerId: ctx.streamerId },
        select: { id: true },
      });
      deletedStreamerChannelIds = streamerChannels.map((c) => c.id);
      if (streamerChannels.length > 0) {
        // 其他觀眾摘要列存有本頻道 displayName/avatarUrl，streamerId
        // 設 null 後讀取端 COALESCE 會退回舊值，須一併改回頻道名與空頭像
        await tx.$executeRaw(Prisma.sql`
      UPDATE viewer_channel_summary vcs
      SET "displayName" = c."channelName", "avatarUrl" = ''
      FROM channels c
      WHERE vcs."channelId" = c.id
        AND vcs."channelId" IN (${Prisma.join(streamerChannels.map((c) => c.id))})
    `);
        // AEQ #57 phase 1：channel_daily_stats 已 @@ignore/停寫；刪帳仍須
        // raw SQL 清 legacy 訂閱數，phase 2 刪表同批移除此句。
        await tx.$executeRaw(Prisma.sql`
          UPDATE channel_daily_stats
          SET "subsTotal" = NULL, "subsDelta" = NULL
          WHERE "channelId" IN (${Prisma.join(streamerChannels.map((c) => c.id))})
        `);
      }
      await tx.channel.updateMany({
        where: { streamerId: ctx.streamerId },
        data: { streamerId: null, source: ChannelSource.EXTERNAL },
      });
    }
    return {
      streamerAnonymized,
      settingTemplates: deletedSettingTemplates,
      subscriptionSnapshots: deletedSubscriptionSnapshots,
      videos: deletedVideos,
      clips: deletedClips,
      cheerEvents: deletedCheerEvents,
      cheerDailyAggs: deletedCheerDailyAggs,
      deletedStreamerChannelIds,
    };
  }

  private async anonymizeViewerCheersAndClips(
    tx: Prisma.TransactionClient,
    twitchUserId: string
  ): Promise<number> {
    // 觀眾側——在別人頻道的 cheer 以原 twitchUserId 匿名化，
    // bits 保留給實況主收益統計（daily agg 總額不變），身分清除；
    // isAnonymous=true 使 getTopSupporters 不再顯示此人
    // AEQ #57 phase 1：message 已 @ignore 且既有值已清除；刪帳仍 raw
    // scrub 殘留留言，phase 2 刪欄同批移除此句。必須在 updateMany
    // 把 twitchUserId 清成 null 之前，否則 WHERE 找不到原列。
    await tx.$executeRaw(Prisma.sql`
      UPDATE cheer_events SET message = NULL WHERE "twitchUserId" = ${twitchUserId}
    `);
    const anonymizedCheers = (
      await tx.cheerEvent.updateMany({
        where: { twitchUserId: twitchUserId },
        data: { twitchUserId: null, userName: null, isAnonymous: true },
      })
    ).count;
    // 本人在他人頻道剪的 clip 留有 creatorId/Name，一併清掉
    await tx.clip.updateMany({
      where: { creatorId: twitchUserId },
      data: { creatorId: null, creatorName: null },
    });
    return anonymizedCheers;
  }

  private async deleteTokensAndViewerData(
    tx: Prisma.TransactionClient,
    ctx: AnonymizationContext
  ): Promise<ViewerDataDeletionResult> {
    // 2. 刪除 Twitch token。注意：登入時只建立一筆 token 列，同時帶
    //    viewerId 與 streamerId（ownerType: "streamer"），所以按 viewerId
    //    刪一定會連 streamer 的 token 一併撤銷——這是必然發生且預期的
    //    （使用者已要求刪除帳號），不是邊緣情況。
    const deletedTokenRows = ctx.streamerId
      ? await tx.$queryRaw<Array<{ accessToken: string; refreshToken: string | null }>>(
          Prisma.sql`DELETE FROM "twitch_tokens" WHERE "viewerId" = ${ctx.viewerId} OR "streamerId" = ${ctx.streamerId} RETURNING "accessToken", "refreshToken"`
        )
      : await tx.$queryRaw<Array<{ accessToken: string; refreshToken: string | null }>>(
          Prisma.sql`DELETE FROM "twitch_tokens" WHERE "viewerId" = ${ctx.viewerId} RETURNING "accessToken", "refreshToken"`
        );
    const deletedAccessTokens = deletedTokenRows.flatMap((row) => [
      row.accessToken,
      ...(row.refreshToken ? [row.refreshToken] : []),
    ]);
    const deletedTokens = { count: deletedTokenRows.length };

    // 3. 刪除敏感詳細記錄 - 聊天訊息
    const deletedMessages = await tx.viewerChannelMessage.deleteMany({
      where: { viewerId: ctx.viewerId },
    });

    // 3b. 刪除訊息日聚合（只刪原始訊息會留下統計）
    const deletedMessageAggs = await tx.viewerChannelMessageDailyAgg.deleteMany({
      where: { viewerId: ctx.viewerId },
    });

    // 3c. 刪除每日 / 終身 / 摘要統計
    const deletedDailyStats = await tx.viewerChannelDailyStat.deleteMany({
      where: { viewerId: ctx.viewerId },
    });
    const deletedLifetimeStats = await tx.viewerChannelLifetimeStats.deleteMany({
      where: { viewerId: ctx.viewerId },
    });
    const deletedSummaries = await tx.viewerChannelSummary.deleteMany({
      where: { viewerId: ctx.viewerId },
    });

    // 3d. 刪除追蹤清單（viewer 型與 streamer 型都要；舊資料可能有
    //     userType: AccountType.STREAMER、userId: streamerId 的記錄）
    const deletedFollows = await tx.userFollow.deleteMany({
      where: {
        OR: ctx.streamerId
          ? [
              { userId: ctx.viewerId, userType: AccountType.VIEWER },
              { userId: ctx.streamerId, userType: AccountType.STREAMER },
            ]
          : [{ userId: ctx.viewerId, userType: AccountType.VIEWER }],
      },
    });

    // 3e. 刪除 extension heartbeat dedup 紀錄
    const deletedHeartbeatDedups = await tx.extensionHeartbeatDedup.deleteMany({
      where: { viewerId: ctx.viewerId },
    });

    // OA 清除標記也要刪。viewer 列只匿名化不刪，
    // FK cascade 不會觸發；標記留著等於保留「在哪些頻道清過訊息」關聯。
    await tx.viewerMessageClearMarker.deleteMany({ where: { viewerId: ctx.viewerId } });

    // WN（ARC-11，方案 C-3）：watch-time 重算待辦同理要刪，否則
    // 補撈會反覆排已刪帳者的重算（資格檢查會擋下並刪列，但待辦
    // 本身留著等於保留頻道關聯）。用 raw SQL 免新 model 的 client
    // 依賴；本 tx 第一條仍是 UPDATE viewers，不影響鎖序 invariant。
    await tx.$executeRaw(
      Prisma.sql`DELETE FROM watch_time_recalc_queue WHERE "viewerId" = ${ctx.viewerId}::text`
    );

    // 3f. 刪除匯出工作 rows，並用 RETURNING 一次拿回要 unlink 的檔案路徑
    //（檔案在 commit 後才 unlink）。9：tx 內 DELETE …
    // RETURNING 在 PostgreSQL READ COMMITTED 下是精確的，兩種順序都涵蓋——
    // 匯出的完成更新先 commit：DELETE 會等它的 row lock，重新評估後刪掉
    // 最新版本，RETURNING 拿到新的 downloadPath；更新在 DELETE 之後才
    // 執行：拿到 P2025，由 processExportJob 的既有分支 unlink。表名
    // export_jobs 來自 ExportJob 的 @@map，欄位沒有 @map 所以是駝峰命名。
    // 這條語句不是 tx 的第一條，不影響 M6 的 invariant（viewer UPDATE
    // 仍是第一條）。
    // 一併 RETURNING id，commit 後刪掉對應的匯出暫存目錄。
    const deletedExportRows = await tx.$queryRaw<
      Array<{ id: string; downloadPath: string | null }>
    >(
      Prisma.sql`DELETE FROM "export_jobs" WHERE "viewerId" = ${ctx.viewerId} RETURNING "id", "downloadPath"`
    );
    const deletedExportJobIds = deletedExportRows
      .map((row) => row.id)
      .filter((id): id is string => Boolean(id));
    const deletedExportPaths = deletedExportRows
      .map((row) => row.downloadPath)
      .filter((downloadPath): downloadPath is string => Boolean(downloadPath));

    // 4. 刪除儀表板佈局
    const deletedLayouts = await tx.viewerDashboardLayout.deleteMany({
      where: { viewerId: ctx.viewerId },
    });

    // 5. 刪除隱私同意記錄
    const deletedConsent = await tx.viewerPrivacyConsent
      .delete({
        where: { viewerId: ctx.viewerId },
      })
      .catch((): null => null); // 可能不存在

    // 審計列保留但清空 IP/UA（個資）
    await tx.privacyAuditLog.updateMany({
      where: { viewerId: ctx.viewerId },
      data: { ipAddress: null, userAgent: null },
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
      exportJobs: deletedExportRows.length,
      deletedAccessTokens,
      deletedExportPaths,
      deletedExportJobIds,
    };
  }

  private async finalizeDeletionInTransaction(
    tx: Prisma.TransactionClient,
    ctx: AnonymizationContext,
    deleted: ViewerDataDeletionResult
  ): Promise<void> {
    // 6. 記錄審計日誌（稽核紀錄本身保留，不刪）
    await tx.privacyAuditLog.create({
      data: {
        viewerId: ctx.viewerId,
        action: PrivacyAuditAction.ACCOUNT_DELETED,
        details: JSON.stringify({
          anonymizedUserId: ctx.anonymizedUserId,
          deletedMessages: ctx.preDeletedMessages + deleted.messages,
          deletedLayouts: deleted.dashboardLayouts,
          deletedTokens: deleted.tokens,
          executedAt: new Date().toISOString(),
        }),
      },
    });

    // 7. 請求已在 tx 外 claim 為 executing，這裡標記 executed；
    // count=0 代表狀態被外部改動，throw 回滾。
    const claimed = await tx.deletionRequest.updateMany({
      where: { viewerId: ctx.viewerId, status: DeletionRequestStatus.EXECUTING },
      data: { status: DeletionRequestStatus.EXECUTED },
    });
    if (claimed.count === 0) {
      throw new DeletionRequestNotPendingError("刪除請求已撤銷或尚未到期");
    }
  }

  // commit 後清理：失效快取、斷 socket、撤銷 token、unlink 匯出檔。
  // 順序不可變（舊 tokenVersion 不能在逐檔 unlink 期間繼續有效）。
  // 回傳實際 unlink 的匯出檔案數。
  private async postCommitCleanup(
    ctx: AnonymizationContext,
    txResult: AnonymizationTxResult
  ): Promise<number> {
    const {
      counts,
      deletedAccessTokens,
      deletedExportPaths,
      deletedExportJobIds,
      deletedStreamerChannelIds,
    } = txResult;
    // commit 後立即失效本機快取並斷開 socket，再 unlink/revoke；舊
    // tokenVersion 不能在逐檔 unlink 期間繼續有效。
    viewerMessageRepository.invalidateViewerLookupCache(ctx.twitchUserId);
    refreshViewerAuthSnapshot(ctx.viewerId, [ctx.twitchUserId, ctx.anonymizedUserId]);
    webSocketGateway.disconnectViewerSockets(ctx.viewerId);
    // 刪帳後清 viewer/streamer tag 的個人統計快取，
    // 不讓個資副本在 Redis/本機多活一個 TTL。失敗只 warn，不影響刪帳結果；
    // 放在 revoke（外部網路）之前，不被其延遲拖住。
    try {
      await cacheManager.invalidateTag(`viewer:${ctx.viewerId}`);
      // 他人摘要列已 scrub，列表快取也要失效
      if (counts.streamerAnonymized) {
        await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
      }
      if (counts.streamerAnonymized && ctx.streamerId) {
        await cacheManager.invalidateTag(`streamer:${ctx.streamerId}`);
      }
      for (const channelId of deletedStreamerChannelIds) {
        await cacheManager.invalidateTag(`channel:${channelId}`); // TL
      }
    } catch (error) {
      logger.warn("AccountDeletion", "刪帳後失效個人統計快取失敗", error);
    }
    await revokeTwitchTokensBestEffort(deletedAccessTokens);

    // commit 成功後才 unlink 匯出 ZIP（失敗只 log，不影響刪除結果；
    // transaction 失敗時 rows 還在、檔案也還在，下次可重試）。
    // 路徑來自 tx 內
    // DELETE … RETURNING，包含刪除開始後才完成的匯出；路徑不進回傳的
    // deletedCounts（只是檔案系統路徑，不該出現在 API 回應裡）。
    let exportFilesDeleted = 0;
    for (const downloadPath of deletedExportPaths) {
      try {
        await fs.promises.unlink(downloadPath);
        exportFilesDeleted += 1;
      } catch (error) {
        logger.error("AccountDeletion", `刪除匯出檔案失敗（${downloadPath}）`, error);
      }
    }
    // 匯出中途被 kill 留下的暫存目錄（明文個資）也要清掉；
    // 方法內部失敗只 log，這裡再包一層避免影響刪除結果。
    try {
      await dataExportService.removeExportTempDirsForJobs(deletedExportJobIds);
    } catch (error) {
      logger.error("AccountDeletion", "刪除匯出暫存目錄失敗", error);
    }

    // info log 不帶 viewerId（已刪帳號的 id 不該留在 log），只記事件
    logger.info(
      "AccountDeletion",
      `帳號已匿名化: 刪除 ${counts.messages} 則訊息, ${counts.dashboardLayouts} 個佈局, ` +
        `${counts.tokens} 個 token, ${counts.dailyStats} 筆每日統計, ${counts.follows} 筆追蹤, ` +
        `${counts.exportJobs} 個匯出工作（${exportFilesDeleted} 個檔案）`
    );
    return exportFilesDeleted;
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
        executionScheduledAt: { lte: now },
        OR: [
          { status: DeletionRequestStatus.PENDING },
          // 中斷殘留的 executing 逾時後重新執行
          {
            status: DeletionRequestStatus.EXECUTING,
            executionStartedAt: { lt: new Date(now.getTime() - 30 * 60 * 1000) },
          },
          { status: DeletionRequestStatus.EXECUTING, executionStartedAt: null },
        ],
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
          // 錯誤關聯改用 hashLogId 短 hash，不記 viewerId 明文
          logger.error(
            "AccountDeletion",
            `匿名化失敗 (viewer=${hashLogId(item.value.viewerId)}): ${item.value.result.message}`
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
