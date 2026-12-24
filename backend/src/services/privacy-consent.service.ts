/**
 * Privacy Consent Service
 * 管理觀眾的細粒度隱私同意設定
 *
 * Story 2.5: 觀眾隱私與授權控制
 */

import { prisma } from "../db/prisma";
import type { Prisma, ViewerPrivacyConsent } from "@prisma/client";

// 第 3 輪審查 H1：10 個 collect* 欄位的唯一來源。Zod schema
//（viewer.schema.ts）與 controller 的 validFields 都用它，不要再寫第三份。
export const PRIVACY_COLLECT_FIELDS = [
  "collectDailyWatchTime",
  "collectWatchTimeDistribution",
  "collectMonthlyAggregates",
  "collectChatMessages",
  "collectInteractions",
  "collectInteractionFrequency",
  "collectBadgeProgress",
  "collectFootprintData",
  "collectRankings",
  "collectRadarAnalysis",
] as const;

export type PrivacyCollectField = (typeof PRIVACY_COLLECT_FIELDS)[number];

// 隱私設定更新 DTO
export type PrivacySettingsUpdate = Partial<Record<PrivacyCollectField, boolean>>;

export class PrivacyConsentService {
  /**
   * 為觀眾建立預設的隱私同意設定
   * 首次登入時呼叫，所有收集項目預設為啟用 (Opt-Out 模式)
   */
  async createDefaultConsent(
    viewerId: string,
    client: Prisma.TransactionClient | typeof prisma = prisma
  ): Promise<ViewerPrivacyConsent> {
    // 第 6 輪審查 AX：upsert 避免兩個並行首次登入/設定請求撞 unique 變 500；
    // update:{} 不動既有 collect* 設定。
    try {
      return await client.viewerPrivacyConsent.upsert({
        where: { viewerId },
        create: { viewerId, consentVersion: "v1.0" },
        update: {},
      });
    } catch (error) {
      // TZ：tx 內撞 P2002 後交易已中止（25P02），同 tx 後備查詢必失敗；
      // 直接拋出讓外層 runConsentTx 重跑整個 tx。非 tx 才走後備。
      if ((error as { code?: unknown } | null)?.code !== "P2002" || client !== prisma) throw error;
      const existing = await client.viewerPrivacyConsent.findUnique({ where: { viewerId } });
      if (!existing) throw error;
      return existing;
    }
  }

  /**
   * 獲取觀眾的隱私同意設定
   */
  async getConsent(viewerId: string): Promise<ViewerPrivacyConsent | null> {
    return prisma.viewerPrivacyConsent.findUnique({
      where: { viewerId },
    });
  }

  /**
   * 更新觀眾的隱私同意設定
   */
  async updateConsent(
    viewerId: string,
    settings: PrivacySettingsUpdate,
    client: Prisma.TransactionClient | typeof prisma = prisma
  ): Promise<ViewerPrivacyConsent> {
    try {
      return await client.viewerPrivacyConsent.upsert({
        where: { viewerId },
        create: { viewerId, consentVersion: "v1.0", ...settings },
        update: settings,
      });
    } catch (error) {
      // TZ：同 createDefaultConsent，tx 內直接拋 P2002 讓外層重跑整個 tx
      if ((error as { code?: unknown } | null)?.code !== "P2002" || client !== prisma) throw error;
      return client.viewerPrivacyConsent.update({
        where: { viewerId },
        data: settings,
      });
    }
  }

  /**
   * 獲取所有類別的同意狀態（用於前端顯示）
   */
  async getAllConsentStatus(
    viewerId: string
  ): Promise<PrivacySettingsUpdate & { consentVersion: string }> {
    const consent = await this.getConsent(viewerId);

    if (!consent) {
      // 返回預設值（全部啟用）
      return {
        consentVersion: "v1.0",
        collectDailyWatchTime: true,
        collectWatchTimeDistribution: true,
        collectMonthlyAggregates: true,
        collectChatMessages: true,
        collectInteractions: true,
        collectInteractionFrequency: true,
        collectBadgeProgress: true,
        collectFootprintData: true,
        collectRankings: true,
        collectRadarAnalysis: true,
      };
    }

    return {
      consentVersion: consent.consentVersion,
      collectDailyWatchTime: consent.collectDailyWatchTime,
      collectWatchTimeDistribution: consent.collectWatchTimeDistribution,
      collectMonthlyAggregates: consent.collectMonthlyAggregates,
      collectChatMessages: consent.collectChatMessages,
      collectInteractions: consent.collectInteractions,
      collectInteractionFrequency: consent.collectInteractionFrequency,
      collectBadgeProgress: consent.collectBadgeProgress,
      collectFootprintData: consent.collectFootprintData,
      collectRankings: consent.collectRankings,
      collectRadarAnalysis: consent.collectRadarAnalysis,
    };
  }
}

// 匯出單例
export const privacyConsentService = new PrivacyConsentService();
