import { z } from "zod";

import type { SubscriptionSnapshot } from "@prisma/client";

import { prisma } from "../../db/prisma";
import { parseRawRows, rawBigIntToNumber } from "../../db/raw-rows";
import { cacheManager, CacheKeys, CacheTTL } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { hashLogId } from "../../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import { CacheTags } from "../../constants";
import { addUtcDays, startOfUtcDay, toUtcDateKey } from "../../utils/iso-date";
import { BITS_TO_USD_RATE, QUERY_LIMITS } from "../../config/revenue.config";
import {
  REVENUE_QUERY_TIMEOUT,
  estimatePeriodSubscriptionRevenue,
  withRevenueQueryTimeout,
} from "./revenue.helpers";
import { isTimeoutWithCode } from "../../utils/timeout.utils";
import {
  bitsStatsSchema,
  revenueOverviewSchema,
  subscriptionStatsSchema,
  type BitsStats,
  type RevenueOverview,
  type SubscriptionStats,
} from "./revenue.types";

const topSupportersSchema = z.array(
  z.object({ userName: z.string(), totalBits: z.number(), eventCount: z.number() })
);

// 自 revenue.service 拆出，行為與原版完全相同。
// 收益查詢（訂閱/Bits 趨勢、總覽、Top 贊助者）。ensureBitsDailyAggFresh
// 經 callbacks 接 bits-agg 元件；prewarm 留在 facade 編排三個公開 getter。

export interface RevenueStatsCallbacks {
  ensureBitsDailyAggFresh: (streamerId: string, startDateKey: string) => Promise<void>;
}

export class RevenueStats {
  constructor(private readonly callbacks: RevenueStatsCallbacks) {}

  /**
   * 獲取訂閱統計趨勢（帶快取）
   */
  async getSubscriptionStats(streamerId: string, days: number = 30): Promise<SubscriptionStats[]> {
    // 參數驗證
    if (!streamerId?.trim()) {
      throw new Error("Invalid streamerId");
    }
    if (days < QUERY_LIMITS.MIN_DAYS || days > QUERY_LIMITS.MAX_DAYS) {
      throw new Error(`Days must be between ${QUERY_LIMITS.MIN_DAYS} and ${QUERY_LIMITS.MAX_DAYS}`);
    }

    const effectiveDays = days;

    // 使用快取（3 分鐘 TTL，CacheTTL.MEDIUM）
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueSubscriptions(streamerId, effectiveDays),
      async () => {
        // N 天視窗含今天共 N 個日曆日（往回 N-1 天），
        // 與其他統計口徑一致；舊寫法往回 N 天變 N+1 天
        const startDate = startOfUtcDay(addUtcDays(new Date(), -(effectiveDays - 1)));

        try {
          const snapshots = await withRevenueQueryTimeout(
            () =>
              prisma.$queryRaw<
                Array<
                  Pick<
                    SubscriptionSnapshot,
                    | "snapshotDate"
                    | "tier1Count"
                    | "tier2Count"
                    | "tier3Count"
                    | "totalSubscribers"
                    | "estimatedRevenue"
                  >
                >
              >`
              SELECT
                "snapshotDate"::timestamp AS "snapshotDate",
                "tier1Count",
                "tier2Count",
                "tier3Count",
                "totalSubscribers",
                "estimatedRevenue"
              FROM subscription_snapshots
              WHERE "streamerId" = ${streamerId}
                AND "snapshotDate" >= ${toUtcDateKey(startDate)}::date
              ORDER BY "snapshotDate" ASC
              LIMIT ${effectiveDays}
            `
          );

          return snapshots.map((snap) => ({
            date: toUtcDateKey(snap.snapshotDate),
            tier1Count: snap.tier1Count,
            tier2Count: snap.tier2Count,
            tier3Count: snap.tier3Count,
            totalSubscribers: snap.totalSubscribers,
            estimatedRevenue: snap.estimatedRevenue || 0,
          }));
        } catch (error) {
          // 逾時不再吞成 []（會被快取且讓前端以為沒有訂閱），往上丟給 504
          if (isTimeoutWithCode(error, REVENUE_QUERY_TIMEOUT)) {
            logger.error(
              "RevenueService",
              `getSubscriptionStats query timeout for streamer ${hashLogId(streamerId)}`
            );
          }
          throw error;
        }
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_SUBSCRIPTIONS],
      { schema: z.array(subscriptionStatsSchema) }
    );
  }

  /**
   * 獲取 Bits 統計趨勢（帶快取，優化為資料庫聚合）
   */
  async getBitsStats(streamerId: string, days: number = 30): Promise<BitsStats[]> {
    // 參數驗證
    if (!streamerId?.trim()) {
      throw new Error("Invalid streamerId");
    }
    if (days < QUERY_LIMITS.MIN_DAYS || days > QUERY_LIMITS.MAX_DAYS) {
      throw new Error(`Days must be between ${QUERY_LIMITS.MIN_DAYS} and ${QUERY_LIMITS.MAX_DAYS}`);
    }

    const effectiveDays = days;

    // 使用快取（3 分鐘 TTL，CacheTTL.MEDIUM）
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueBits(streamerId, effectiveDays),
      async () => {
        // N 天視窗含今天共 N 個日曆日（往回 N-1 天），
        // 與其他統計口徑一致；舊寫法往回 N 天變 N+1 天
        const startDate = startOfUtcDay(addUtcDays(new Date(), -(effectiveDays - 1)));
        const startDateKey = toUtcDateKey(startDate);

        try {
          // 先刷新日聚合表，再從聚合表讀取，避免每次掃描 cheer_events
          // 重算也要在逾時保護內，否則卡住時請求會一直掛著、到不了 504。
          // 逾時包在鎖外面：鎖等 DB 查詢結束或 lease 120 秒到期才放，
          // 後續請求不會疊加重算。
          await withRevenueQueryTimeout(() =>
            this.callbacks.ensureBitsDailyAggFresh(streamerId, startDateKey)
          );

          // date::text 回 YYYY-MM-DD 字串直接比較；totalBits/eventCount 為 Int。
          const results = parseRawRows(
            "revenue-bits-daily",
            z.object({ date: z.string(), totalBits: z.number(), eventCount: z.number() }),
            await withRevenueQueryTimeout(
              () =>
                prisma.$queryRaw`
              SELECT
                date::text AS date,
                "totalBits",
                "eventCount"
              FROM cheer_daily_agg
              WHERE "streamerId" = ${streamerId}
                AND date >= ${startDateKey}
              ORDER BY date ASC
              LIMIT ${effectiveDays}
            `
            )
          );

          return results.map((row) => ({
            date: row.date.slice(0, 10),
            totalBits: Number(row.totalBits),
            estimatedRevenue: Number(row.totalBits) * BITS_TO_USD_RATE,
            eventCount: Number(row.eventCount),
          }));
        } catch (error) {
          // 逾時不再吞成 []，往上丟給 504
          if (isTimeoutWithCode(error, REVENUE_QUERY_TIMEOUT)) {
            logger.error(
              "RevenueService",
              `getBitsStats query timeout for streamer ${hashLogId(streamerId)}`
            );
          }
          throw error;
        }
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS],
      { schema: z.array(bitsStatsSchema) }
    );
  }

  /**
   * 獲取收益總覽（帶快取）
   * 優化：使用 Promise.all 平行查詢
   */
  async getRevenueOverview(streamerId: string): Promise<RevenueOverview> {
    // 參數驗證
    if (!streamerId?.trim()) {
      throw new Error("Invalid streamerId");
    }

    // 使用快取（30 秒 TTL，CacheTTL.SHORT，因為是總覽資料需要較即時）
    const cacheKey = CacheKeys.revenueOverview(streamerId);
    const staleKey = `${cacheKey}:stale`;

    // 逾時時 factory 直接 reject（不寫主快取、不把全 0 寫進 staleKey）。
    // 只有 staleKey 裡有「上次成功查到的真值」才回它並標 stale: true，且不寫回主快取，
    // 下一次請求會重新查；完全沒有舊值就讓 QUERY_TIMEOUT 往上丟，controller 回 504。
    // 保留 stale 回退的理由：overview 是收益頁首屏，短暫 DB 壅塞時顯示「標記過的舊值」
    // 比整塊錯誤好；staleKey 只在成功時寫（TTL MEDIUM），不會再出現假 0。
    try {
      return await this.loadRevenueOverview(streamerId, cacheKey, staleKey);
    } catch (error) {
      if (!isTimeoutWithCode(error, REVENUE_QUERY_TIMEOUT)) {
        throw error;
      }
      logger.error(
        "RevenueService",
        `getRevenueOverview query timeout for streamer ${hashLogId(streamerId)}`
      );
      const stale = cacheManager.get<RevenueOverview>(staleKey);
      if (stale) {
        return { ...stale, stale: true };
      }
      throw error;
    }
  }

  loadRevenueOverview(
    streamerId: string,
    cacheKey: string,
    staleKey: string
  ): Promise<RevenueOverview> {
    return cacheManager.getOrSetWithTags(
      cacheKey,
      async () => {
        // 獲取本月 Bits 統計的起始時間
        const now = new Date();
        const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const startOfMonthKey = toUtcDateKey(startOfMonth);
        const todayKey = toUtcDateKey(now);
        // 本月已過天數含今天（Bits 含今天、PDF 的 N 天亦含今天）
        const monthToDateDays = now.getUTCDate();

        // 重算納入逾時保護（同 getBitsStats）
        await withRevenueQueryTimeout(() =>
          this.callbacks.ensureBitsDailyAggFresh(streamerId, startOfMonthKey)
        );

        // 使用 Promise.all 平行查詢（不開 transaction）
        const [latestSnapshot, monthSnapshots, bitsRows] = await withRevenueQueryTimeout(() =>
          Promise.all([
            prisma.subscriptionSnapshot.findFirst({
              where: { streamerId },
              orderBy: { snapshotDate: "desc" },
            }),
            // 本月快照供折算平均月費率（只用最新快照外推整段，
            // 費率一變總額就跳；平均與 PDF 同口徑）。不用
            // aggregate _avg：它略過 NULL，PDF 把 NULL 當 0。
            prisma.subscriptionSnapshot.findMany({
              where: {
                streamerId,
                snapshotDate: { gte: startOfMonth, lte: startOfUtcDay(now) },
              },
              select: { estimatedRevenue: true },
            }),
            prisma.$queryRaw`
              SELECT
                COALESCE(SUM("totalBits"), 0) as "totalBits",
                COALESCE(SUM("eventCount"), 0) as "eventCount"
              FROM cheer_daily_agg
              WHERE "streamerId" = ${streamerId}
                AND date >= ${startOfMonthKey}
                AND date <= ${todayKey}
            `,
          ])
        );

        // COALESCE(SUM(...),0) 非 null；SUM(Int) 回 bigint，邊界轉 number。
        const parsedBitsRows = parseRawRows(
          "revenue-overview-bits",
          z.object({ totalBits: rawBigIntToNumber, eventCount: rawBigIntToNumber }),
          bitsRows
        );
        const totalBits = Number(parsedBitsRows[0]?.totalBits || 0);
        const bitsEventCount = Number(parsedBitsRows[0]?.eventCount || 0);
        const bitsRevenue = totalBits * BITS_TO_USD_RATE;

        const subRevenue = latestSnapshot?.estimatedRevenue || 0;
        const monthToDateSubRevenue = estimatePeriodSubscriptionRevenue(
          monthSnapshots,
          monthToDateDays
        );

        const payload = {
          subscriptions: {
            hasSnapshot: latestSnapshot !== null,
            current: latestSnapshot?.totalSubscribers || 0,
            estimatedMonthlyRevenue: subRevenue,
            tier1: latestSnapshot?.tier1Count || 0,
            tier2: latestSnapshot?.tier2Count || 0,
            tier3: latestSnapshot?.tier3Count || 0,
          },
          bits: {
            totalBits,
            estimatedRevenue: bitsRevenue,
            eventCount: bitsEventCount,
          },
          // 舊混用期間總額（整月費率 + 本月至今 Bits）：保留
          // 供舊前端佔比計算不爆（新前端改讀 monthToDate），
          // 勿再顯示，待舊前端退場後移除。
          totalEstimatedRevenue: subRevenue + bitsRevenue,
          monthToDate: {
            startDate: startOfMonthKey,
            endDate: todayKey,
            days: monthToDateDays,
            snapshotDays: monthSnapshots.length,
            subscriptionRevenue: monthToDateSubRevenue,
            totalRevenue: (monthToDateSubRevenue ?? 0) + bitsRevenue,
          },
        };

        return payload;
      },
      CacheTTL.SHORT,
      [`streamer:${streamerId}`, CacheTags.REVENUE_OVERVIEW],
      {
        schema: revenueOverviewSchema,
        // staleKey 在主鍵確定寫入後才寫（onFillCommitted），
        // 跨實例失效的 version 比對擋下主鍵時 staleKey 也不寫；
        // 讀取只讀 L1，寫入加 localOnly 不再死寫 Redis。
        onFillCommitted: (value) => {
          cacheManager.setWithTags(staleKey, value, CacheTTL.MEDIUM, [`streamer:${streamerId}`], {
            localOnly: true,
          });
        },
      }
    );
  }

  /**
   * 獲取 Top 贊助者排行榜
   */
  async getTopSupporters(
    streamerId: string,
    limit: number = 10,
    days: number = 30
  ): Promise<Array<{ userName: string; totalBits: number; eventCount: number }>> {
    // 參數驗證
    if (!streamerId?.trim()) {
      throw new Error("Invalid streamerId");
    }
    if (limit < QUERY_LIMITS.MIN_LIMIT || limit > QUERY_LIMITS.MAX_LIMIT) {
      throw new Error(
        `Limit must be between ${QUERY_LIMITS.MIN_LIMIT} and ${QUERY_LIMITS.MAX_LIMIT}`
      );
    }
    if (days < QUERY_LIMITS.MIN_DAYS || days > QUERY_LIMITS.MAX_DAYS) {
      throw new Error(`Days must be between ${QUERY_LIMITS.MIN_DAYS} and ${QUERY_LIMITS.MAX_DAYS}`);
    }
    // 與 getBitsStats 同口徑：含今天共 days 個 UTC 日曆日，排行與
    // 每日圖/摘要卡同期間（舊版無日期條件，選 7 天仍列全歷史排行）。
    const startDateKey = toUtcDateKey(startOfUtcDay(addUtcDays(new Date(), -(days - 1))));

    // 原本每次彙總全歷史再逐人查最新名稱
    // （limit 上限 100 人 = 101 條查詢）且無快取。改一條 SQL：先以
    // twitchUserId 分組（改名不拆列）取前 limit 名，再 LATERAL 取每人
    // 最新名稱（語意同舊 findFirst：不濾 isAnonymous）；結果快取
    // 3 分鐘（CacheTTL.MEDIUM），tag 比照其他 revenue 查詢掛 streamer
    // tag，deleteRevenueCache / invalidateTag 都清得到。
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueTopSupporters(streamerId, limit, days),
      async () => {
        // LEFT JOIN LATERAL 無列時 userName null；SUM/COUNT 回 bigint。
        const rows = parseRawRows(
          "revenue-top-supporters",
          z.object({
            userName: z.string().nullable(),
            totalBits: rawBigIntToNumber,
            eventCount: rawBigIntToNumber,
          }),
          await prisma.$queryRaw`
          SELECT
            latest."userName" AS "userName",
            agg."totalBits" AS "totalBits",
            agg."eventCount" AS "eventCount"
          FROM (
            SELECT
              "twitchUserId",
              COALESCE(SUM(bits), 0) AS "totalBits",
              COUNT(*) AS "eventCount"
            FROM cheer_events
            WHERE "streamerId" = ${streamerId}
              AND "isAnonymous" = false
              AND "twitchUserId" IS NOT NULL
              AND "cheeredDate" >= ${startDateKey}::date
            GROUP BY "twitchUserId"
            ORDER BY "totalBits" DESC, "twitchUserId" ASC
            LIMIT ${limit}
          ) agg
          LEFT JOIN LATERAL (
            SELECT "userName"
            FROM cheer_events
            WHERE "streamerId" = ${streamerId}
              AND "twitchUserId" = agg."twitchUserId"
              AND "userName" IS NOT NULL
            ORDER BY "cheeredAt" DESC
            LIMIT 1
          ) latest ON true
          ORDER BY agg."totalBits" DESC, agg."twitchUserId" ASC
        `
        );
        return rows.map((row) => ({
          userName: row.userName || "Unknown",
          totalBits: Number(row.totalBits),
          eventCount: Number(row.eventCount),
        }));
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_TOP_SUPPORTERS],
      { schema: topSupportersSchema }
    );
  }
}
