import { toUtcDateKey } from "../utils/iso-date";
import { Prisma, type ViewerChannelLifetimeStats } from "@prisma/client";
import { z } from "zod";

import { parseRawRows, rawBigIntToNumber } from "../db/raw-rows";
import { prisma } from "../db/prisma";
import { hashLogId } from "../utils/log-hash";
import { lockViewerEligible } from "../utils/viewer-eligibility";
import { lockViewerWrites } from "../utils/viewer-write-lock";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { isInfrastructureError } from "../utils/db-errors";

interface LifetimeStatsResult {
  totalWatchTimeMinutes: number;
  totalSessions: number; // For daily stats, this might be days watched roughly
  avgSessionMinutes: number;
  firstWatchedAt: Date | null;
  lastWatchedAt: Date | null;

  totalMessages: number;
  totalChatMessages: number;
  totalSubscriptions: number;
  totalCheers: number;
  totalBits: number;

  trackingStartedAt: Date;
  trackingDays: number;
  longestStreakDays: number;
  currentStreakDays: number;

  activeDaysLast30: number;
  activeDaysLast90: number;
  mostActiveMonth: string | null;
  mostActiveMonthCount: number;
}

// 依 PG 聚合語意驗證——MIN(date) 回 Date（無列 null）、
// COUNT/SUM(integer) 回 bigint（邊界轉 number）、COALESCE(...,0) 非 null。
const activitySummaryRowSchema = z.object({
  channelId: z.string(),
  trackingStartedAt: z.date().nullable(),
  trackingDays: rawBigIntToNumber,
  activeDaysLast30: rawBigIntToNumber,
  activeDaysLast90: rawBigIntToNumber,
  mostActiveMonth: z.string().nullable(),
  mostActiveMonthCount: rawBigIntToNumber,
});
type ActivitySummaryRow = z.infer<typeof activitySummaryRowSchema>;

const streakSummaryRowSchema = z.object({
  channelId: z.string(),
  longestStreakDays: rawBigIntToNumber,
  currentStreakDays: rawBigIntToNumber,
});
type StreakSummaryRow = z.infer<typeof streakSummaryRowSchema>;

type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

interface AggregateStatsOptions {
  preventDecreases?: boolean;
}

function normalizeDateToDay(value: unknown): string | null {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }

  if (typeof value === "number") {
    const fromNumber = new Date(value);
    if (!Number.isNaN(fromNumber.getTime())) {
      return toUtcDateKey(fromNumber);
    }
    return null;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return toUtcDateKey(value);
  }

  if (typeof value === "string") {
    const fromString = new Date(value);
    if (!Number.isNaN(fromString.getTime())) {
      return toUtcDateKey(fromString);
    }
  }

  return null;
}

// 觀看、訊息、活躍日都為 0 即視為「沒有任何資料」
function isEmptyLifetimeStats(stats: LifetimeStatsResult): boolean {
  return (
    stats.totalSessions === 0 &&
    stats.totalWatchTimeMinutes === 0 &&
    stats.totalMessages === 0 &&
    stats.totalSubscriptions === 0 &&
    stats.totalCheers === 0 &&
    stats.totalBits === 0 &&
    stats.trackingDays === 0
  );
}

/**
 * activeDaysLast30/90 的視窗起點（含當天）。以前用「現在 - 30/90 天」
 * 再 ::date，配上 `d >= 起點` 會包含今天在內共 31/91 個日曆日。改為今天 UTC 午夜往回
 * 29/89 天，剛好 30/90 天。aggregator 與 update-lifetime-stats job 的 stale 偵測共用
 * 這個函式，兩邊定義一致，否則重算後仍「不一致」會每天重複重算。
 */
export function getActiveDaysWindowStarts(now: Date = new Date()): {
  thirtyDaysAgo: Date;
  ninetyDaysAgo: Date;
} {
  const dayMs = 24 * 60 * 60 * 1000;
  const todayUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    thirtyDaysAgo: new Date(todayUtcMidnight - 29 * dayMs),
    ninetyDaysAgo: new Date(todayUtcMidnight - 89 * dayMs),
  };
}

// calculateStats 結果組裝原樣抽出（complexity/行數豁免），
// 所有 || / ?? / ternary 語意不改寫。
interface DailyStatsAggregate {
  _sum: { watchSeconds: number | null };
  _count: number;
  _min: { date: Date | null };
  _max: { date: Date | null };
}

interface MessageStatsAggregate {
  _sum: {
    totalMessages: number | null;
    chatMessages: number | null;
    subscriptions: number | null;
    cheers: number | null;
    totalBits: number | null;
  };
}

function buildBaseLifetimeStats(
  dailyStatsAgg: DailyStatsAggregate,
  messageAggsAgg: MessageStatsAggregate
): Pick<
  LifetimeStatsResult,
  | "totalWatchTimeMinutes"
  | "totalSessions"
  | "avgSessionMinutes"
  | "firstWatchedAt"
  | "lastWatchedAt"
  | "totalMessages"
  | "totalChatMessages"
  | "totalSubscriptions"
  | "totalCheers"
  | "totalBits"
> {
  // ========== 基礎統計 ==========

  const totalWatchTimeSeconds = dailyStatsAgg._sum.watchSeconds || 0;
  const totalWatchTimeMinutes = Math.floor(totalWatchTimeSeconds / 60);
  const totalSessions = dailyStatsAgg._count || 0;
  const avgSessionMinutes =
    totalSessions > 0 ? Math.floor(totalWatchTimeMinutes / totalSessions) : 0;

  const firstWatchedAt = dailyStatsAgg._min.date || null;
  const lastWatchedAt = dailyStatsAgg._max.date || null;

  // ========== 訊息統計 ==========

  const totalMessages = messageAggsAgg._sum.totalMessages || 0;
  const totalChatMessages = messageAggsAgg._sum.chatMessages || 0;
  const totalSubscriptions = messageAggsAgg._sum.subscriptions || 0;
  const totalCheers = messageAggsAgg._sum.cheers || 0;
  const totalBits = messageAggsAgg._sum.totalBits || 0;

  return {
    totalWatchTimeMinutes,
    totalSessions,
    avgSessionMinutes,
    firstWatchedAt,
    lastWatchedAt,
    totalMessages,
    totalChatMessages,
    totalSubscriptions,
    totalCheers,
    totalBits,
  };
}

function buildActivityLifetimeStats(
  activitySummary: ActivitySummaryRow | undefined,
  streakSummary: StreakSummaryRow | undefined
): Pick<
  LifetimeStatsResult,
  | "trackingStartedAt"
  | "trackingDays"
  | "longestStreakDays"
  | "currentStreakDays"
  | "activeDaysLast30"
  | "activeDaysLast90"
  | "mostActiveMonth"
  | "mostActiveMonthCount"
> {
  // ========== 忠誠度與連續簽到 ==========
  const trackingStartedAt = normalizeDateToDay(activitySummary?.trackingStartedAt)
    ? new Date(normalizeDateToDay(activitySummary?.trackingStartedAt) as string)
    : new Date();
  const trackingDays = Number(activitySummary?.trackingDays || 0);
  const longestStreak = Number(streakSummary?.longestStreakDays || 0);
  const currentStreak = Number(streakSummary?.currentStreakDays || 0);

  // ========== 活躍度 (最近 30/90 天 + 最活躍月份) ==========
  const activeDaysLast30 = Number(activitySummary?.activeDaysLast30 || 0);
  const activeDaysLast90 = Number(activitySummary?.activeDaysLast90 || 0);
  const mostActiveMonth = activitySummary?.mostActiveMonth || null;
  const mostActiveMonthCount = Number(activitySummary?.mostActiveMonthCount || 0);

  return {
    trackingStartedAt,
    trackingDays,
    longestStreakDays: longestStreak,
    currentStreakDays: currentStreak,
    activeDaysLast30,
    activeDaysLast90,
    mostActiveMonth,
    mostActiveMonthCount,
  };
}

interface LifetimeStatsEntry {
  channelId: string;
  stats: LifetimeStatsResult;
}

// 多列 VALUES：一句 upsert 寫整批配對。欄位逐一轉型，
// 首列日期/月份為 null 時型別仍可推導，不靠首列值猜型別。
function buildUpsertValues(viewerId: string, entries: LifetimeStatsEntry[]): Prisma.Sql {
  return Prisma.join(
    entries.map(
      ({ channelId, stats }) => Prisma.sql`(
        gen_random_uuid()::text,
        ${viewerId}::text,
        ${channelId}::text,
        ${stats.totalWatchTimeMinutes}::integer,
        ${stats.totalSessions}::integer,
        ${stats.avgSessionMinutes}::integer,
        ${stats.firstWatchedAt}::timestamp,
        ${stats.lastWatchedAt}::timestamp,
        ${stats.totalMessages}::integer,
        ${stats.totalChatMessages}::integer,
        ${stats.totalSubscriptions}::integer,
        ${stats.totalCheers}::integer,
        ${stats.totalBits}::integer,
        ${stats.trackingStartedAt}::timestamp,
        ${stats.trackingDays}::integer,
        ${stats.longestStreakDays}::integer,
        ${stats.currentStreakDays}::integer,
        ${stats.activeDaysLast30}::integer,
        ${stats.activeDaysLast90}::integer,
        ${stats.mostActiveMonth}::text,
        ${stats.mostActiveMonthCount}::integer,
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )`
    )
  );
}

/** 每交易配對上限（見 aggregateStatsBatch 說明） */
export const LIFETIME_BATCH_CHUNK_SIZE = 50;

export class LifetimeStatsAggregatorService {
  /**
   * 計算並更新特定觀眾在特定頻道的全時段統計
   */
  public async aggregateStats(
    viewerId: string,
    channelId: string,
    options?: AggregateStatsOptions
  ): Promise<void> {
    try {
      const preventDecreases = options?.preventDecreases ?? true;

      // calculateStats 搬進 tx、FOR SHARE 鎖之後執行。
      // 鎖外先算會讀到清除訊息前的舊 aggs，清除 commit 後再把已清訊息數
      // 寫回 lifetime（preventDecreases 永遠降不回來）。READ COMMITTED 下
      // 鎖後語句讀到清除後狀態。
      await prisma.$transaction(
        async (tx) => {
          // 兩種模式都要拿鎖（共用 per-viewer advisory lock，與心跳/
          // 訊息 flush、watch-time 重算序列化）：完整重算無條件覆寫，
          // 會蓋掉剛 commit 的增量；增量 GREATEST 會用舊快照把剛
          // 下修的值拉回高值。鎖序 advisory → FOR SHARE 與 flush 一致。
          await lockViewerWrites(tx, [viewerId]);
          const eligible = await lockViewerEligible(tx, viewerId);
          if (!eligible) {
            return;
          }
          const stats = this.requireStats(
            await this.calculateStats(tx, viewerId, [channelId]),
            channelId
          );
          if (preventDecreases) {
            await this.upsertStatsPreventDecrease(tx, viewerId, [{ channelId, stats }]);
          } else {
            await this.upsertStatsFull(tx, viewerId, [{ channelId, stats }]);
          }
        },
        { maxWait: 6000, timeout: 15000 }
      );

      // 不在正式 log 記 viewer+channel 組合（個人行為明細）。
      logger.debug("LifetimeStats", "Aggregated lifetime stats");
    } catch (error) {
      // 錯誤關聯改用 hashLogId 短 hash，不記 viewerId 明文
      logger.error(
        "LifetimeStats",
        `Error aggregating stats for viewer=${hashLogId(viewerId)}: ${error}`
      );
      throw error;
    }
  }

  public async aggregateStatsWithChannel(
    viewerId: string,
    channelId: string,
    options?: AggregateStatsOptions
  ) {
    const preventDecreases = options?.preventDecreases ?? true;

    // 同 aggregateStats，鎖後才計算，避免清除競態寫回舊值
    await prisma.$transaction(
      async (tx) => {
        // 與 flush delta 序列化（同 aggregateStats）
        await lockViewerWrites(tx, [viewerId]);
        const eligible = await lockViewerEligible(tx, viewerId);
        if (!eligible) {
          return;
        }
        const stats = this.requireStats(
          await this.calculateStats(tx, viewerId, [channelId]),
          channelId
        );

        // 完全沒有活動資料時不寫 DB（以前首次訪問就 upsert
        // 一筆全 0 列，污染排名母體）；沒有就回 null 讓上層走空結構分支。
        if (isEmptyLifetimeStats(stats)) {
          return;
        }

        if (preventDecreases) {
          await this.upsertStatsPreventDecrease(tx, viewerId, [{ channelId, stats }]);
        } else {
          await this.upsertStatsFull(tx, viewerId, [{ channelId, stats }]);
        }
      },
      { maxWait: 6000, timeout: 15000 }
    );

    return prisma.viewerChannelLifetimeStats.findUnique({
      where: { viewerId_channelId: { viewerId, channelId } },
      // 足跡頁首次開啟時直接用這裡的回傳列，顯示名稱要一併帶出
      include: {
        channel: { select: { channelName: true, streamer: { select: { displayName: true } } } },
      },
    });
  }

  /**
   * 批次計算並更新同一觀眾多個頻道：每 50 配對一個交易
   * （advisory lock 與 eligibility 只做一次、calculateStats
   * 分組查詢、upsert 多列一句），取代逐配對交易。分塊上限
   * 是必要條件：flush 交易同為 15 秒且等同一把鎖，鎖持有
   * 期間隨配對數成長會讓整批 flush 逾時；一句 upsert 每列
   * 約 20 個參數，過大也可能超過參數上限。timeout 維持
   * 15 秒不放大。
   *
   * 失敗隔離：整塊失敗且為基礎設施錯誤（連線/鎖逾時等）時
   * 整塊計失敗、不拆逐配對（逐配對只會每筆再等一次逾時）；
   * 其他錯誤（毒丸列）fallback 逐配對舊路徑，定位失敗配對，
   * 其餘照常寫入。full 模式（preventDecreases=false）先以
   * retryDatabaseOperation 整塊重試暫時性錯誤，再 fallback。
   * 匿名化/不符合資格的觀眾比照單配對版算成功（頻道仍進
   * affectedChannels 觸發排名重算）。
   */
  public async aggregateStatsBatch(
    viewerId: string,
    channelIds: string[],
    options?: AggregateStatsOptions
  ): Promise<{
    succeeded: string[];
    failed: Array<{ channelId: string; error: unknown }>;
  }> {
    const preventDecreases = options?.preventDecreases ?? true;
    // 去重並排序：重複 channelId 會讓多列 upsert 的 ON CONFLICT
    // 直接報錯；排序讓鎖定與寫入順序穩定
    const uniqueChannelIds = [...new Set(channelIds)].sort();
    const succeeded: string[] = [];
    const failed: Array<{ channelId: string; error: unknown }> = [];

    for (let i = 0; i < uniqueChannelIds.length; i += LIFETIME_BATCH_CHUNK_SIZE) {
      const chunk = uniqueChannelIds.slice(i, i + LIFETIME_BATCH_CHUNK_SIZE);
      const runChunk = () =>
        prisma.$transaction(
          async (tx) => {
            await lockViewerWrites(tx, [viewerId]);
            const eligible = await lockViewerEligible(tx, viewerId);
            if (!eligible) {
              return;
            }
            const statsByChannel = await this.calculateStats(tx, viewerId, chunk);
            const entries = chunk.map((channelId) => ({
              channelId,
              stats: this.requireStats(statsByChannel, channelId),
            }));
            if (preventDecreases) {
              await this.upsertStatsPreventDecrease(tx, viewerId, entries);
            } else {
              await this.upsertStatsFull(tx, viewerId, entries);
            }
          },
          { maxWait: 6000, timeout: 15000 }
        );
      try {
        // 全量長跑中一次暫時性交易逾時不該讓整塊重來（重算冪等）；
        // 增量隔天會再選中，不加重試負擔（同逐配對版語意）
        await (preventDecreases ? runChunk() : retryDatabaseOperation(runChunk));
        succeeded.push(...chunk);
      } catch (error) {
        if (chunk.length === 1 || isInfrastructureError(error)) {
          logger.error(
            "LifetimeStats",
            `Batch aggregate failed for viewer=${hashLogId(viewerId)} (${chunk.length} channels): ${error}`
          );
          for (const channelId of chunk) {
            failed.push({ channelId, error });
          }
          continue;
        }
        // 毒丸隔離：逐配對 fallback，失敗只計該配對
        for (const channelId of chunk) {
          try {
            const aggregate = () => this.aggregateStats(viewerId, channelId, { preventDecreases });
            await (preventDecreases ? aggregate() : retryDatabaseOperation(aggregate));
            succeeded.push(channelId);
          } catch (pairError) {
            failed.push({ channelId, error: pairError });
          }
        }
      }
    }

    return { succeeded, failed };
  }

  private async upsertStatsPreventDecrease(
    tx: TxClient,
    viewerId: string,
    entries: LifetimeStatsEntry[]
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO viewer_channel_lifetime_stats (
        id,
        "viewerId",
        "channelId",
        "totalWatchTimeMinutes",
        "totalSessions",
        "avgSessionMinutes",
        "firstWatchedAt",
        "lastWatchedAt",
        "totalMessages",
        "totalChatMessages",
        "totalSubscriptions",
        "totalCheers",
        "totalBits",
        "trackingStartedAt",
        "trackingDays",
        "longestStreakDays",
        "currentStreakDays",
        "activeDaysLast30",
        "activeDaysLast90",
        "mostActiveMonth",
        "mostActiveMonthCount",
        "createdAt",
        "updatedAt"
      ) VALUES ${buildUpsertValues(viewerId, entries)}
      ON CONFLICT("viewerId", "channelId") DO UPDATE SET
        "totalWatchTimeMinutes" = CASE
          WHEN viewer_channel_lifetime_stats."totalWatchTimeMinutes" > excluded."totalWatchTimeMinutes"
            THEN viewer_channel_lifetime_stats."totalWatchTimeMinutes"
          ELSE excluded."totalWatchTimeMinutes"
        END,
        "totalSessions" = CASE
          WHEN viewer_channel_lifetime_stats."totalSessions" > excluded."totalSessions"
            THEN viewer_channel_lifetime_stats."totalSessions"
          ELSE excluded."totalSessions"
        END,
        "avgSessionMinutes" = excluded."avgSessionMinutes",
        "firstWatchedAt" = CASE
          WHEN viewer_channel_lifetime_stats."firstWatchedAt" IS NULL THEN excluded."firstWatchedAt"
          WHEN excluded."firstWatchedAt" IS NULL THEN viewer_channel_lifetime_stats."firstWatchedAt"
          WHEN viewer_channel_lifetime_stats."firstWatchedAt" < excluded."firstWatchedAt" + INTERVAL '1 day'
            THEN viewer_channel_lifetime_stats."firstWatchedAt"
          ELSE excluded."firstWatchedAt"
        END,
        "lastWatchedAt" = CASE
          WHEN viewer_channel_lifetime_stats."lastWatchedAt" IS NULL THEN excluded."lastWatchedAt"
          WHEN excluded."lastWatchedAt" IS NULL THEN viewer_channel_lifetime_stats."lastWatchedAt"
          WHEN viewer_channel_lifetime_stats."lastWatchedAt" >= excluded."lastWatchedAt"
            THEN viewer_channel_lifetime_stats."lastWatchedAt"
          ELSE excluded."lastWatchedAt"
        END,
        "totalMessages" = CASE
          WHEN viewer_channel_lifetime_stats."totalMessages" > excluded."totalMessages"
            THEN viewer_channel_lifetime_stats."totalMessages"
          ELSE excluded."totalMessages"
        END,
        "totalChatMessages" = CASE
          WHEN viewer_channel_lifetime_stats."totalChatMessages" > excluded."totalChatMessages"
            THEN viewer_channel_lifetime_stats."totalChatMessages"
          ELSE excluded."totalChatMessages"
        END,
        "totalSubscriptions" = CASE
          WHEN viewer_channel_lifetime_stats."totalSubscriptions" > excluded."totalSubscriptions"
            THEN viewer_channel_lifetime_stats."totalSubscriptions"
          ELSE excluded."totalSubscriptions"
        END,
        "totalCheers" = CASE
          WHEN viewer_channel_lifetime_stats."totalCheers" > excluded."totalCheers"
            THEN viewer_channel_lifetime_stats."totalCheers"
          ELSE excluded."totalCheers"
        END,
        "totalBits" = CASE
          WHEN viewer_channel_lifetime_stats."totalBits" > excluded."totalBits"
            THEN viewer_channel_lifetime_stats."totalBits"
          ELSE excluded."totalBits"
        END,
        "trackingStartedAt" = excluded."trackingStartedAt",
        "trackingDays" = excluded."trackingDays",
        "longestStreakDays" = excluded."longestStreakDays",
        "currentStreakDays" = excluded."currentStreakDays",
        "activeDaysLast30" = excluded."activeDaysLast30",
        "activeDaysLast90" = excluded."activeDaysLast90",
        "mostActiveMonth" = excluded."mostActiveMonth",
        "mostActiveMonthCount" = excluded."mostActiveMonthCount",
        "updatedAt" = CURRENT_TIMESTAMP
    `);
  }

  /**
   * 完整重算 upsert：總量允許下降，但 first/lastWatchedAt
   * 若既有精確時間落在重算日期的同一天，保留精確值，不要被 daily date
   * 的 UTC 午夜覆蓋。mostActiveMonth 與 count 必須一起寫。
   */
  private async upsertStatsFull(
    tx: TxClient,
    viewerId: string,
    entries: LifetimeStatsEntry[]
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO viewer_channel_lifetime_stats (
        id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalSessions",
        "avgSessionMinutes", "firstWatchedAt", "lastWatchedAt", "totalMessages",
        "totalChatMessages", "totalSubscriptions", "totalCheers", "totalBits",
        "trackingStartedAt", "trackingDays", "longestStreakDays", "currentStreakDays",
        "activeDaysLast30", "activeDaysLast90", "mostActiveMonth",
        "mostActiveMonthCount", "createdAt", "updatedAt"
      ) VALUES ${buildUpsertValues(viewerId, entries)}
      ON CONFLICT("viewerId", "channelId") DO UPDATE SET
        "totalWatchTimeMinutes" = excluded."totalWatchTimeMinutes",
        "totalSessions" = excluded."totalSessions",
        "avgSessionMinutes" = excluded."avgSessionMinutes",
        "firstWatchedAt" = CASE
          WHEN excluded."firstWatchedAt" IS NOT NULL
            AND viewer_channel_lifetime_stats."firstWatchedAt" >= excluded."firstWatchedAt"
            AND viewer_channel_lifetime_stats."firstWatchedAt" < excluded."firstWatchedAt" + INTERVAL '1 day'
            THEN viewer_channel_lifetime_stats."firstWatchedAt"
          ELSE excluded."firstWatchedAt"
        END,
        "lastWatchedAt" = CASE
          WHEN excluded."lastWatchedAt" IS NOT NULL
            AND viewer_channel_lifetime_stats."lastWatchedAt" >= excluded."lastWatchedAt"
            AND viewer_channel_lifetime_stats."lastWatchedAt" < excluded."lastWatchedAt" + INTERVAL '1 day'
            THEN viewer_channel_lifetime_stats."lastWatchedAt"
          ELSE excluded."lastWatchedAt"
        END,
        "totalMessages" = excluded."totalMessages",
        "totalChatMessages" = excluded."totalChatMessages",
        "totalSubscriptions" = excluded."totalSubscriptions",
        "totalCheers" = excluded."totalCheers",
        "totalBits" = excluded."totalBits",
        "trackingStartedAt" = excluded."trackingStartedAt",
        "trackingDays" = excluded."trackingDays",
        "longestStreakDays" = excluded."longestStreakDays",
        "currentStreakDays" = excluded."currentStreakDays",
        "activeDaysLast30" = excluded."activeDaysLast30",
        "activeDaysLast90" = excluded."activeDaysLast90",
        "mostActiveMonth" = excluded."mostActiveMonth",
        "mostActiveMonthCount" = excluded."mostActiveMonthCount",
        "updatedAt" = CURRENT_TIMESTAMP
    `);
  }

  /**
   * 批次查詢同一觀眾多個頻道的 lifetime 統計來源：四組查詢
   * （daily/message groupBy、activity/streak 分組 raw SQL）
   * 與配對數無關，單配對也走同一路徑（傳單元素陣列），
   * 不維護兩份 SQL。
   */
  private async queryAggregates(
    client: TxClient,
    viewerId: string,
    channelIds: string[],
    thirtyDaysAgo: Date,
    ninetyDaysAgo: Date
  ) {
    const inputChannels = Prisma.sql`SELECT unnest(ARRAY[${Prisma.join(
      channelIds.map((id) => Prisma.sql`${id}::text`)
    )}]) AS "channelId"`;

    return Promise.all([
      // 只算 watchSeconds > 0 的「觀看日」。純聊天日（watchSeconds=0）
      // 以前會被算進 totalSessions/avgSessionMinutes/first/lastWatchedAt，與
      // 頻道頁摘要（sessionCount 只計 watchSeconds > 0）定義不一致。_sum
      // 不受影響（0 不改變總和）。trackingDays/activeDays/streak 仍由下方
      // active_dates 以「任何活動日」計算。注意：增量 job 用
      // preventDecreases（GREATEST），既有偏高的 totalSessions 與偏早的
      // firstWatchedAt 不會自動修正，部署後需手動跑一次
      // runLifetimeStatsUpdate(true)。
      client.viewerChannelDailyStat.groupBy({
        by: ["channelId"],
        where: { viewerId, channelId: { in: channelIds }, watchSeconds: { gt: 0 } },
        _sum: { watchSeconds: true },
        _count: true,
        _min: { date: true },
        _max: { date: true },
      }),
      client.viewerChannelMessageDailyAgg.groupBy({
        by: ["channelId"],
        where: { viewerId, channelId: { in: channelIds } },
        _sum: {
          totalMessages: true,
          chatMessages: true,
          subscriptions: true,
          cheers: true,
          totalBits: true,
        },
      }),
      client.$queryRaw(Prisma.sql`
      WITH input AS (${inputChannels}),
      active_dates AS (
        SELECT "channelId", date AS d
        FROM viewer_channel_daily_stats
        WHERE "viewerId" = ${viewerId} AND "channelId" = ANY(${channelIds}::text[])
        UNION
        SELECT "channelId", date AS d
        FROM viewer_channel_message_daily_aggs
        WHERE "viewerId" = ${viewerId} AND "channelId" = ANY(${channelIds}::text[])
      ),
      month_counts AS (
        SELECT "channelId", TO_CHAR(d, 'YYYY-MM') AS month, COUNT(*) AS cnt
        FROM active_dates
        GROUP BY "channelId", month
      ),
      best_month AS (
        SELECT DISTINCT ON ("channelId") "channelId", month, cnt
        FROM month_counts
        ORDER BY "channelId", cnt DESC, month DESC
      )
      SELECT
        input."channelId" AS "channelId",
        MIN(ad.d) AS "trackingStartedAt",
        COUNT(ad.d) AS "trackingDays",
        COALESCE(SUM(CASE WHEN ad.d >= ${thirtyDaysAgo}::date THEN 1 ELSE 0 END), 0) AS "activeDaysLast30",
        COALESCE(SUM(CASE WHEN ad.d >= ${ninetyDaysAgo}::date THEN 1 ELSE 0 END), 0) AS "activeDaysLast90",
        bm.month AS "mostActiveMonth",
        COALESCE(bm.cnt, 0) AS "mostActiveMonthCount"
      FROM input
      LEFT JOIN active_dates ad ON ad."channelId" = input."channelId"
      LEFT JOIN best_month bm ON bm."channelId" = input."channelId"
      GROUP BY input."channelId", bm.month, bm.cnt
    `),
      client.$queryRaw(Prisma.sql`
      WITH input AS (${inputChannels}),
      active_dates AS (
        SELECT "channelId", date AS d
        FROM viewer_channel_daily_stats
        WHERE "viewerId" = ${viewerId} AND "channelId" = ANY(${channelIds}::text[])
        UNION
        SELECT "channelId", date AS d
        FROM viewer_channel_message_daily_aggs
        WHERE "viewerId" = ${viewerId} AND "channelId" = ANY(${channelIds}::text[])
      ),
      ordered AS (
        SELECT
          "channelId",
          d,
          LAG(d) OVER (PARTITION BY "channelId" ORDER BY d) AS prev_d
        FROM active_dates
      ),
      boundaries AS (
        SELECT
          "channelId",
          d,
          CASE
            WHEN prev_d IS NULL THEN 1
            WHEN (d::date - prev_d::date) = 1 THEN 0
            ELSE 1
          END AS is_new_group
        FROM ordered
      ),
      grouped AS (
        SELECT
          "channelId",
          d,
          SUM(is_new_group) OVER (
            PARTITION BY "channelId" ORDER BY d ROWS UNBOUNDED PRECEDING
          ) AS grp
        FROM boundaries
      ),
      streaks AS (
        SELECT
          "channelId",
          grp,
          COUNT(*) AS streak_len,
          MAX(d) AS streak_end
        FROM grouped
        GROUP BY "channelId", grp
      ),
      latest AS (
        SELECT "channelId", MAX(d) AS last_d
        FROM active_dates
        GROUP BY "channelId"
      )
      SELECT
        input."channelId" AS "channelId",
        COALESCE(
          (SELECT MAX(streak_len) FROM streaks WHERE streaks."channelId" = input."channelId"),
          0
        ) AS "longestStreakDays",
        CASE
          WHEN latest.last_d IS NULL THEN 0
          WHEN ((NOW() AT TIME ZONE 'UTC')::date - latest.last_d::date) <= 1
            THEN COALESCE(
              (
                SELECT streak_len
                FROM streaks
                WHERE streaks."channelId" = input."channelId"
                  AND streak_end = latest.last_d
                ORDER BY grp DESC
                LIMIT 1
              ),
              0
            )
          ELSE 0
        END AS "currentStreakDays"
      FROM input
      LEFT JOIN latest ON latest."channelId" = input."channelId"
    `),
    ]);
  }

  private requireStats(
    statsByChannel: Map<string, LifetimeStatsResult>,
    channelId: string
  ): LifetimeStatsResult {
    const stats = statsByChannel.get(channelId);
    if (!stats) {
      throw new Error(`lifetime stats missing for channel ${channelId}`);
    }
    return stats;
  }

  // 回傳 Map 必含每個輸入 channelId：無來源列的配對以零值補齊
  // （groupBy 不回傳它們，漏補會讓 stale 配對每天重選、永遠修不好）。
  private async calculateStats(
    client: TxClient,
    viewerId: string,
    channelIds: string[]
  ): Promise<Map<string, LifetimeStatsResult>> {
    const now = new Date();
    // 30/90 天視窗（含今天），與 job 的 stale 偵測共用定義
    const { thirtyDaysAgo, ninetyDaysAgo } = getActiveDaysWindowStarts(now);
    const [dailyStatsAggs, messageAggsAggs, activitySummaryRows, streakSummaryRows] =
      await this.queryAggregates(client, viewerId, channelIds, thirtyDaysAgo, ninetyDaysAgo);

    const dailyByChannel = new Map(dailyStatsAggs.map((row) => [row.channelId, row]));
    const messageByChannel = new Map(messageAggsAggs.map((row) => [row.channelId, row]));
    const activityByChannel = new Map(
      parseRawRows("lifetime-activity-summary", activitySummaryRowSchema, activitySummaryRows).map(
        (row) => [row.channelId, row]
      )
    );
    const streakByChannel = new Map(
      parseRawRows("lifetime-streak-summary", streakSummaryRowSchema, streakSummaryRows).map(
        (row) => [row.channelId, row]
      )
    );

    const emptyDaily: DailyStatsAggregate = {
      _sum: { watchSeconds: null },
      _count: 0,
      _min: { date: null },
      _max: { date: null },
    };
    const emptyMessage: MessageStatsAggregate = {
      _sum: {
        totalMessages: null,
        chatMessages: null,
        subscriptions: null,
        cheers: null,
        totalBits: null,
      },
    };

    return new Map(
      channelIds.map((channelId) => [
        channelId,
        {
          ...buildBaseLifetimeStats(
            dailyByChannel.get(channelId) ?? emptyDaily,
            messageByChannel.get(channelId) ?? emptyMessage
          ),
          ...buildActivityLifetimeStats(
            activityByChannel.get(channelId),
            streakByChannel.get(channelId)
          ),
        },
      ])
    );
  }

  /**
   * 更新頻道的排名 (Percentile Ranking)
   * 使用批量 SQL 寫入，降低逐筆 UPDATE 造成的寫入鎖競爭
   */
  public async updatePercentileRankings(channelId: string): Promise<void> {
    // 刪除「視窗內有列更新才重算」
    // 閘門。呼叫端（job）只對本輪 aggregate 成功返回的頻道呼叫，本就
    // 知道哪些頻道變了；閘門用 updatedAt 再猜一次只會猜錯：全量配對
    // 階段超過視窗（預設 24h）時早期頻道的列全早於 cutoff，排名靜默
    // 略過且 outcome 仍 completed，重跑也一樣略過、永遠不收斂；收集
    // 後才刪帳的競態下母體少一列、其餘列 updatedAt 沒動，正該重算卻
    // 被略過。空頻道 UPDATE 影響 0 列，不需先 count，每頻道少兩次
    // 查詢，順帶消除 count 未包重試、暫時性失敗要整輪重跑的問題
    // （只剩下方已包 retry 的冪等 UPDATE，job 層不另包避免巢狀）。
    // 有人變動時整個頻道的排名都可能位移，舊寫法只寫回
    // 近期變動的列（JOIN changed），其他人的百分位會永遠停在舊值。改為全頻道
    // 重算，但只寫值真的有變的列（IS DISTINCT FROM），避免無謂的整表 UPDATE。
    // ORDER BY 不含 id，同分者同名次（PERCENT_RANK 的 peer
    // 語意）；加 id 會讓同分的人依 cuid 字串順序拿到不同百分位。
    // 全頻道 UPDATE 的上鎖順序由查詢計畫決定，與依
    // viewerId 排序的訊息/心跳 flush 可能互等死鎖（40P01）；flush 端會
    // 自動重排，本句冪等可重跑，包 retry 避免排名停舊值到隔天。
    // 母體不足兩人時沒有可比較的對象，百分位留空值讓足跡頁
    // 隱藏排名卡；只剩一人時 PERCENT_RANK 恆為零，寫入會讓
    // 唯一觀眾看見「前百分之百」的假排名。母體只算未關閉
    // 排名開關者，兩人中一人關閉時另一人同樣留空值。
    const changedRows = await retryDatabaseOperation(() =>
      prisma.$executeRaw(Prisma.sql`
      WITH ranked AS (
        SELECT
          ls.id,
          COUNT(*) OVER () AS population,
          PERCENT_RANK() OVER (ORDER BY ls."totalWatchTimeMinutes") * 100.0 AS "watchPercentile",
          PERCENT_RANK() OVER (ORDER BY ls."totalMessages") * 100.0 AS "messagePercentile"
        FROM viewer_channel_lifetime_stats ls
        WHERE ls."channelId" = ${channelId}
          -- 排名開關關閉者不進母體：排除條件放在算 PERCENT_RANK
          -- 的這一層，LEFT JOIN 回全頻道後其百分位變 NULL。
          AND NOT EXISTS (
            SELECT 1 FROM viewer_privacy_consents c
            WHERE c."viewerId" = ls."viewerId" AND c."collectRankings" = false
          )
      ), desired AS (
        SELECT ls.id, r."watchPercentile", r."messagePercentile"
        FROM viewer_channel_lifetime_stats ls
        -- 母體不足兩人時不接回排名值，百分位留空值隱藏排名卡
        LEFT JOIN ranked r ON r.id = ls.id AND r.population > 1
        WHERE ls."channelId" = ${channelId}
      )
      UPDATE viewer_channel_lifetime_stats AS target
      SET
        "watchTimePercentile" = desired."watchPercentile",
        "messagePercentile" = desired."messagePercentile"
      FROM desired
      WHERE target.id = desired.id
        AND target."channelId" = ${channelId}
        AND (
          target."watchTimePercentile" IS DISTINCT FROM desired."watchPercentile"
          OR target."messagePercentile" IS DISTINCT FROM desired."messagePercentile"
        )
      `)
    );

    logger.info(
      "LifetimeStats",
      `Updated rankings for channel ${channelId} (${changedRows} rows changed)`
    );
  }

  /**
   * 已存百分位與排名規則不一致的頻道：每日 job 只重算有變動
   * 的頻道，冷門頻道切換開關、或母體增減跨過兩人門檻後若不
   * 另外挑出，百分位與母體永遠停在舊狀態。不一致有三種：
   * 關閉排名者仍存有百分位、母體至少兩人卻有人百分位為空值、
   * 母體只剩一人卻仍存有百分位。第三種若漏挑，唯一觀眾會
   * 繼續看見舊的假排名；反過來把單人空值當不一致挑出，則
   * 重算後仍為空值、每輪佔用挑選名額永不收斂。關閉排名的
   * 頻道優先處理，避免被存量單人頻道擠出名額外。
   */
  public async findRankingInconsistentChannelIds(limit = 500): Promise<string[]> {
    const rows = await prisma.$queryRaw<Array<Pick<ViewerChannelLifetimeStats, "channelId">>>(
      Prisma.sql`
      SELECT s."channelId" AS "channelId"
      FROM (
        SELECT ls."channelId",
          COALESCE(c."collectRankings", true) AS ranked,
          (ls."watchTimePercentile" IS NULL
            OR ls."messagePercentile" IS NULL) AS "hasNull",
          (ls."watchTimePercentile" IS NOT NULL
            OR ls."messagePercentile" IS NOT NULL) AS "hasValue"
        FROM viewer_channel_lifetime_stats ls
        LEFT JOIN viewer_privacy_consents c ON c."viewerId" = ls."viewerId"
      ) s
      GROUP BY s."channelId"
      HAVING COUNT(*) FILTER (WHERE NOT s.ranked AND s."hasValue") > 0
        OR (COUNT(*) FILTER (WHERE s.ranked) > 1
            AND COUNT(*) FILTER (WHERE s.ranked AND s."hasNull") > 0)
        OR (COUNT(*) FILTER (WHERE s.ranked) = 1
            AND COUNT(*) FILTER (WHERE s.ranked AND s."hasValue") > 0)
      ORDER BY COUNT(*) FILTER (WHERE NOT s.ranked AND s."hasValue") > 0 DESC
      LIMIT ${limit}
      `
    );
    return rows.map((row) => row.channelId);
  }
}

export const lifetimeStatsAggregator = new LifetimeStatsAggregatorService();
