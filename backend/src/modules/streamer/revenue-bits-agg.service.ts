import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { hashLogId } from "../../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import { CacheTags } from "../../constants";
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";
import { TimeoutError } from "../../utils/timeout.utils";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { isStatementTimeoutError } from "../../utils/db-errors";
import { addUtcDays, startOfUtcDay, toUtcDateKey } from "../../utils/iso-date";
import { maxDateKey, REVENUE_QUERY_TIMEOUT } from "./revenue.helpers";

// AEE（rescore-2 #1）：自 revenue.service 拆出，行為與原版完全相同。
// cheer_daily_agg 日聚合刷新（單一寫入者）：重試、刷新鎖 lease、
// bootstrap 與近期刷新。ensureFresh 內對 refresh/getLatest 的呼叫經
// callbacks 回 facade this 分派，既有測試 spy 行為不變。

const BITS_DAILY_AGG_REFRESH_TTL_SECONDS = 120;
const BITS_DAILY_AGG_BOOTSTRAP_TTL_SECONDS = 24 * 60 * 60;
const BITS_DAILY_AGG_RECENT_REFRESH_DAYS = 3;
const BITS_DAILY_AGG_MAX_RETRIES = 3;
const BITS_DAILY_AGG_RETRY_BASE_MS = 250;
// ZL：agg 刷新鎖 holder lease。合法最壞約 retry 3×(maxWait 6 秒
// +tx timeout 15 秒)+退避 ≈63 秒，加無逾時的 latest 查詢餘裕取
// 120 秒。holder 卡死（prisma 查詢永不返回）時舊寫法鎖與
// getOrSetWithTags pendingPromises 永不釋放、同 key 請求全接到
// 卡死 factory 到重啟；lease 逾時丟 QUERY_TIMEOUT（晚加入者
// 在自己 20 秒逾時前收到也要回 504/overview stale 回退），
// 鎖與 pending 一起釋放，下個請求重來。被放棄 operation 以
// isExpired 停止後續 retry，不與新一輪疊加；已在跑的語句
// 不受 Prisma tx timeout 取消，仍可能佔連線（殘餘，見
// pool-config 主池 statement_timeout 60 秒（ADP）為最後防線）。
const BITS_DAILY_AGG_LOCK_LEASE_MS = 120 * 1000;

export interface RevenueBitsDailyAggCallbacks {
  refreshBitsDailyAgg: (
    streamerId: string,
    startDateKey: string,
    isExpired?: () => boolean
  ) => Promise<void>;
  getLatestBitsDailyAggDateKey: (streamerId: string) => Promise<string | null>;
}

export class RevenueBitsDailyAgg {
  readonly bitsDailyAggRefreshLocks = new Map<string, Promise<void>>();

  constructor(private readonly callbacks: RevenueBitsDailyAggCallbacks) {}

  async runBitsDailyAggWithRetry(
    operationName: string,
    operation: () => Promise<void>,
    isExpired?: () => boolean
  ): Promise<void> {
    // VW（QUA-7）：手刻重試迴圈收斂到 retryDatabaseOperation；
    // 共 3 次嘗試、退避 250→500ms、逐次 warn。AEZ：57014
    // （statement_timeout）排除立即重試——重算語句剛被 DB 砍掉，
    // 250ms 後重跑只會再占一輪逾時並拖到 lease；改直接丟
    // TimeoutError，讓 overview stale 回退/504 路徑接手（原始
    // 57014 會變 500）。殘餘：tx timeout 15 秒先到時是 P2028，
    // 仍照常重試。
    try {
      await retryDatabaseOperation(operation, {
        maxRetries: BITS_DAILY_AGG_MAX_RETRIES - 1,
        initialDelayMs: BITS_DAILY_AGG_RETRY_BASE_MS,
        backoffMultiplier: 2,
        jitterMs: 0,
        silent: true,
        // ZL：lease 逾時後不再 retry 被放棄的 operation
        shouldRetry: (error) => !(isExpired?.() ?? false) && !isStatementTimeoutError(error),
        onRetry: (error, attempt, delayMs) =>
          logger.warn(
            "RevenueService",
            `${operationName} failed (attempt ${attempt}/${BITS_DAILY_AGG_MAX_RETRIES}), retrying in ${delayMs}ms`,
            error
          ),
      });
    } catch (error) {
      if (isStatementTimeoutError(error)) {
        throw new TimeoutError(REVENUE_QUERY_TIMEOUT, 0, REVENUE_QUERY_TIMEOUT);
      }
      throw error;
    }
  }

  async withBitsDailyAggRefreshLock(
    lockKey: string,
    operation: (isExpired: () => boolean) => Promise<void>
  ): Promise<void> {
    const previous = this.bitsDailyAggRefreshLocks.get(lockKey) || Promise.resolve();

    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    this.bitsDailyAggRefreshLocks.set(lockKey, current);

    await previous;

    // ZL：holder lease（見 BITS_DAILY_AGG_LOCK_LEASE_MS）。
    // waiter 不另設逾時：每代 holder 至多佔 lease，佇列逐代排空。
    let expired = false;
    let leaseTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        operation(() => expired),
        new Promise<never>((_resolve, reject) => {
          leaseTimer = setTimeout(() => {
            expired = true;
            logger.warn(
              "RevenueService",
              `bitsDailyAgg refresh lock lease expired (${BITS_DAILY_AGG_LOCK_LEASE_MS}ms), ` +
                `releasing lock key=${hashLogId(lockKey)}`
            );
            reject(
              new TimeoutError(
                REVENUE_QUERY_TIMEOUT,
                BITS_DAILY_AGG_LOCK_LEASE_MS,
                REVENUE_QUERY_TIMEOUT
              )
            );
          }, BITS_DAILY_AGG_LOCK_LEASE_MS);
          leaseTimer.unref?.();
        }),
      ]);
    } finally {
      if (leaseTimer) {
        clearTimeout(leaseTimer);
      }
      releaseCurrent();
      if (this.bitsDailyAggRefreshLocks.get(lockKey) === current) {
        this.bitsDailyAggRefreshLocks.delete(lockKey);
      }
    }
  }

  async refreshBitsDailyAgg(
    streamerId: string,
    startDateKey: string,
    isExpired?: () => boolean
  ): Promise<void> {
    // WHERE 用 DATE("cheeredDate") 會讓 (streamerId, cheeredDate) 索引
    // 只能用到 streamerId，每次重算都掃該實況主全部歷史 cheer。cheeredDate 寫入時即為
    // UTC 午夜，直接拿欄位跟 startDateKey::date 比較就能走索引範圍掃描。
    // AEQ #57：寫入/GROUP BY 用 cheeredDate::date，同時相容現行
    // cheer_daily_agg.date 字串欄與 phase 2 的 date 欄；非午夜舊資料
    // 也只會併成同一天，不會讓 ON CONFLICT 同句更新同一列兩次。
    await this.runBitsDailyAggWithRetry(
      "refreshBitsDailyAgg",
      async () => {
        // 重算在 tx 內先鎖 streamer 資格，與刪帳 tx 互斥，
        // 否則刪帳刪掉 agg 後重算以舊 snapshot 把收益彙總寫回匿名 streamer
        await prisma.$transaction(
          async (tx) => {
            if (!(await lockFollowOwnerEligible(tx, streamerId, "streamer"))) {
              return;
            }
            await tx.$executeRaw`
        INSERT INTO cheer_daily_agg ("streamerId", date, "totalBits", "eventCount", "updatedAt")
        SELECT
          "streamerId",
          "cheeredDate"::date as date,
          COALESCE(SUM(bits), 0) as "totalBits",
          COUNT(*) as "eventCount",
          CURRENT_TIMESTAMP as "updatedAt"
        FROM cheer_events
        WHERE "streamerId" = ${streamerId}
          AND "cheeredDate" >= ${startDateKey}::date
        GROUP BY "streamerId", "cheeredDate"::date
        ON CONFLICT("streamerId", date) DO UPDATE SET
          "totalBits" = excluded."totalBits",
          "eventCount" = excluded."eventCount",
          "updatedAt" = CURRENT_TIMESTAMP
          `;
          },
          { maxWait: 6000, timeout: 15000 }
        );
      },
      isExpired
    );
  }

  // cheer_daily_agg 改為只由這裡從 cheer_events 重算（單一寫入者），
  // EventSub 不再增量累加。取聚合表最新一天，讓重算從那天補起，涵蓋「超過 3 天
  // 沒人看收益頁」的空窗；走 (streamerId, date) 主鍵，成本是一次索引查詢。
  async getLatestBitsDailyAggDateKey(streamerId: string): Promise<string | null> {
    const rows = await prisma.$queryRaw<Array<{ latest: string | null }>>`
      SELECT MAX(date)::text as latest
      FROM cheer_daily_agg
      WHERE "streamerId" = ${streamerId}
    `;

    return rows[0]?.latest ?? null;
  }

  async ensureBitsDailyAggFresh(streamerId: string, startDateKey: string): Promise<void> {
    const bootstrapKey = `revenue:${streamerId}:bits_daily_agg_bootstrap:${startDateKey}`;

    await cacheManager.getOrSetWithTags(
      bootstrapKey,
      async () => {
        await this.withBitsDailyAggRefreshLock(
          `bootstrap:${streamerId}:${startDateKey}`,
          async (isExpired) => {
            // 不再以「範圍內有沒有任何一筆」判斷要不要 bootstrap。
            // 先看 7 天再看 90 天時，7 天的資料會讓 90 天誤判已有資料而永久少算。
            // 重算是覆寫冪等，且每個範圍受 24h 快取限制最多一次，直接重算即可。
            await this.callbacks.refreshBitsDailyAgg(streamerId, startDateKey, isExpired);
          }
        );
        return true;
      },
      BITS_DAILY_AGG_BOOTSTRAP_TTL_SECONDS,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS_AGG]
    );

    const recentStartDate = startOfUtcDay(
      addUtcDays(new Date(), -BITS_DAILY_AGG_RECENT_REFRESH_DAYS)
    );
    const recentStartKey = maxDateKey(startDateKey, toUtcDateKey(recentStartDate));
    const refreshKey = `revenue:${streamerId}:bits_daily_agg_recent_refresh:${recentStartKey}`;

    await cacheManager.getOrSetWithTags(
      refreshKey,
      async () => {
        await this.withBitsDailyAggRefreshLock(
          `recent:${streamerId}:${recentStartKey}`,
          async (isExpired) => {
            // 聚合表最新一天早於 3 天前時，從那天起重算，補上空窗。
            // 重算是覆寫（不是累加），範圍放寬只多掃描 cheer_events，不會重複計數。
            // 放在快取 resolver 內：命中快取時不多打這次查詢。
            const latestAggKey = await this.callbacks.getLatestBitsDailyAggDateKey(streamerId);
            const refreshFromKey =
              latestAggKey && latestAggKey < recentStartKey
                ? maxDateKey(startDateKey, latestAggKey)
                : recentStartKey;
            // ZL：latest 查詢卡到 lease 逾時就不再啟動重算
            if (!isExpired()) {
              await this.callbacks.refreshBitsDailyAgg(streamerId, refreshFromKey, isExpired);
            }
          }
        );
        return true;
      },
      BITS_DAILY_AGG_REFRESH_TTL_SECONDS,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS_AGG]
    );
  }
}
