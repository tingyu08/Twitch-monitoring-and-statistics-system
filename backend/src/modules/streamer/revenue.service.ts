import { createHash } from "crypto";

import type { ApiClient } from "@twurple/api";

import { prisma } from "../../db/prisma";
import { createRefreshingAuthProvider } from "../../services/twitch-auth-provider";
import { importTwurpleApi } from "../../utils/esm-import";
import { decryptToken } from "../../utils/crypto.utils";
import { cacheManager, CacheKeys, CacheTTL } from "../../utils/cache-manager";
import { logger, redactSecrets } from "../../utils/logger";
import { hashLogId } from "../../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import { CacheTags } from "../../constants";
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";
import { isNonRetryableError } from "../../utils/non-retryable-error";
import {
  SubscriptionLimitExceededError,
  TwitchPermissionDeniedError,
  TwitchReauthRequiredError,
} from "../../utils/errors";
import { TimeoutError, withTimeout } from "../../utils/timeout.utils";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { addUtcDays, startOfUtcDay, toUtcDateKey } from "../../utils/iso-date";
import {
  REVENUE_SHARE,
  BITS_TO_USD_RATE,
  SUBSCRIPTION_SYNC,
  QUERY_LIMITS,
} from "../../config/revenue.config";
import { readEnv } from "../../config/env-schema";
import { AccountType, TokenStatus } from "../../types/db-values";

export interface SubscriptionStats {
  date: string;
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  totalSubscribers: number;
  estimatedRevenue: number;
}

export interface BitsStats {
  date: string;
  totalBits: number;
  estimatedRevenue: number;
  eventCount: number;
}

export interface RevenueOverview {
  subscriptions: {
    current: number;
    estimatedMonthlyRevenue: number;
    tier1: number;
    tier2: number;
    tier3: number;
  };
  bits: {
    totalBits: number;
    estimatedRevenue: number;
    eventCount: number;
  };
  totalEstimatedRevenue: number;
  // 查詢逾時時回最後一次成功的舊值並標記 stale；正常回應不帶此欄位
  stale?: true;
}

// 逾時統一丟這個 message，controller 依此回 504
export const REVENUE_QUERY_TIMEOUT = "QUERY_TIMEOUT";

type SubscriptionCounts = { total: number; tier1: number; tier2: number; tier3: number };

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
// pool-config statement_timeout 量測前不設的取捨）。
const BITS_DAILY_AGG_LOCK_LEASE_MS = 120 * 1000;

export class RevenueService {
  private bitsDailyAggRefreshLocks = new Map<string, Promise<void>>();
  private twurpleClients = new Map<
    string,
    {
      authProvider: unknown;
      apiClient: unknown;
      tokenId: string;
      refreshFingerprint: string | null;
      lastUsedAt: number;
    }
  >();
  // YF：改走 env-schema（寬鬆，非法退預設+啟動警告）；實例建立時讀取，時機不變。
  private readonly twurpleClientTtlMs = readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS");
  private readonly twurpleClientMaxEntries = readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES");
  private readonly twurpleCleanupIntervalMs = readEnv("REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS");
  private twurpleCleanupTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.startTwurpleCleanupTimer();
  }

  private startTwurpleCleanupTimer(): void {
    if (this.twurpleCleanupTimer) {
      return;
    }

    // YF：interval 已由 env-schema 保證 >0 且不溢位，舊 finite>0 守衛移除。
    this.twurpleCleanupTimer = setInterval(() => {
      this.cleanupTwurpleClients(Date.now());
    }, this.twurpleCleanupIntervalMs);

    if (this.twurpleCleanupTimer.unref) {
      this.twurpleCleanupTimer.unref();
    }
  }

  private cleanupTwurpleClients(now = Date.now()): void {
    for (const [key, cached] of this.twurpleClients.entries()) {
      if (now - cached.lastUsedAt > this.twurpleClientTtlMs) {
        this.twurpleClients.delete(key);
      }
    }

    while (this.twurpleClients.size > this.twurpleClientMaxEntries) {
      const oldestKey = this.twurpleClients.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.twurpleClients.delete(oldestKey);
    }
  }

  private toDateKey(date: Date): string {
    return toUtcDateKey(date);
  }

  private addDays(date: Date, days: number): Date {
    return addUtcDays(date, days);
  }

  private maxDateKey(a: string, b: string): string {
    return a > b ? a : b;
  }

  // 以前丟 DB_QUERY_TIMEOUT 再被各 getter 吞成 [] / 全 0 並寫進快取，
  // controller 的 504永遠到不了。改丟 QUERY_TIMEOUT 且不吞，getOrSetWithTags
  // 的 factory reject 時不會寫快取。
  private async withQueryTimeout<T>(operation: () => Promise<T>, timeoutMs = 20000): Promise<T> {
    // VW（QUA-7）：內部統一 withTimeout；方法名保留（測試 spy）。
    // 逾時丟 TimeoutError 但 message 仍為 QUERY_TIMEOUT，catch 以 message 判斷不變。
    return withTimeout(operation(), timeoutMs, REVENUE_QUERY_TIMEOUT);
  }

  private async runBitsDailyAggWithRetry(
    operationName: string,
    operation: () => Promise<void>,
    isExpired?: () => boolean
  ): Promise<void> {
    // VW（QUA-7）：手刻重試迴圈收斂到 retryDatabaseOperation；
    // 語意不變：共 3 次嘗試、所有錯誤都重試、退避 250→500ms、逐次 warn。
    await retryDatabaseOperation(operation, {
      maxRetries: BITS_DAILY_AGG_MAX_RETRIES - 1,
      initialDelayMs: BITS_DAILY_AGG_RETRY_BASE_MS,
      backoffMultiplier: 2,
      jitterMs: 0,
      silent: true,
      // ZL：lease 逾時後不再 retry 被放棄的 operation
      shouldRetry: () => !(isExpired?.() ?? false),
      onRetry: (error, attempt, delayMs) =>
        logger.warn(
          "RevenueService",
          `${operationName} failed (attempt ${attempt}/${BITS_DAILY_AGG_MAX_RETRIES}), retrying in ${delayMs}ms`,
          error
        ),
    });
  }

  private async withBitsDailyAggRefreshLock(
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
            reject(new TimeoutError(REVENUE_QUERY_TIMEOUT, BITS_DAILY_AGG_LOCK_LEASE_MS));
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

  private async refreshBitsDailyAgg(
    streamerId: string,
    startDateKey: string,
    isExpired?: () => boolean
  ): Promise<void> {
    // WHERE 用 DATE("cheeredDate") 會讓 (streamerId, cheeredDate) 索引
    // 只能用到 streamerId，每次重算都掃該實況主全部歷史 cheer。cheeredDate 寫入時即為
    // UTC 午夜，直接拿欄位跟 startDateKey::timestamp 比較就能走索引範圍掃描；
    // date 欄位是字串，輸出用 to_char 維持 YYYY-MM-DD 格式。
    // GROUP BY 用同一個 to_char 運算式：萬一有非午夜的舊資料也只會併成同一天，
    // 不會讓 ON CONFLICT 在同一句裡更新同一列兩次而整句失敗。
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
          to_char("cheeredDate", 'YYYY-MM-DD') as date,
          COALESCE(SUM(bits), 0) as "totalBits",
          COUNT(*) as "eventCount",
          CURRENT_TIMESTAMP as "updatedAt"
        FROM cheer_events
        WHERE "streamerId" = ${streamerId}
          AND "cheeredDate" >= ${startDateKey}::timestamp
        GROUP BY "streamerId", to_char("cheeredDate", 'YYYY-MM-DD')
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
  private async getLatestBitsDailyAggDateKey(streamerId: string): Promise<string | null> {
    const rows = await prisma.$queryRaw<Array<{ latest: string | null }>>`
      SELECT MAX(date) as latest
      FROM cheer_daily_agg
      WHERE "streamerId" = ${streamerId}
    `;

    return rows[0]?.latest ?? null;
  }

  private async ensureBitsDailyAggFresh(streamerId: string, startDateKey: string): Promise<void> {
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
            await this.refreshBitsDailyAgg(streamerId, startDateKey, isExpired);
          }
        );
        return true;
      },
      BITS_DAILY_AGG_BOOTSTRAP_TTL_SECONDS,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS_AGG]
    );

    const recentStartDate = startOfUtcDay(
      this.addDays(new Date(), -BITS_DAILY_AGG_RECENT_REFRESH_DAYS)
    );
    const recentStartKey = this.maxDateKey(startDateKey, this.toDateKey(recentStartDate));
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
            const latestAggKey = await this.getLatestBitsDailyAggDateKey(streamerId);
            const refreshFromKey =
              latestAggKey && latestAggKey < recentStartKey
                ? this.maxDateKey(startDateKey, latestAggKey)
                : recentStartKey;
            // ZL：latest 查詢卡到 lease 逾時就不再啟動重算
            if (!isExpired()) {
              await this.refreshBitsDailyAgg(streamerId, refreshFromKey, isExpired);
            }
          }
        );
        return true;
      },
      BITS_DAILY_AGG_REFRESH_TTL_SECONDS,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS_AGG]
    );
  }

  async prewarmRevenueCache(streamerId: string): Promise<void> {
    await Promise.allSettled([
      this.getRevenueOverview(streamerId),
      this.getSubscriptionStats(streamerId, 30),
      this.getBitsStats(streamerId, 30),
    ]);
  }

  /**
   * 同步訂閱快照到資料庫
   */
  /**
   * 同步訂閱快照到資料庫
   */
  private readonly SYNC_TIMEOUT_MS = 60000; // 60 seconds overall timeout
  // 同一 streamer 同步 in-flight 去重，逾時重試不重複抓取
  private readonly syncInFlight = new Map<string, Promise<void>>();

  async syncSubscriptionSnapshot(streamerId: string): Promise<void> {
    let inner = this.syncInFlight.get(streamerId);
    if (!inner) {
      inner = this._syncSubscriptionSnapshotInner(streamerId).finally(() => {
        if (this.syncInFlight.get(streamerId) === inner) {
          this.syncInFlight.delete(streamerId);
        }
      });
      this.syncInFlight.set(streamerId, inner);
    }
    try {
      // VW：統一 withTimeout；仍以 message 比對 SYNC_OVERALL_TIMEOUT，
      // 不可用 instanceof TimeoutError——內層分頁逾時同為 TimeoutError，
      // 誤判會提前釋放 in-flight 鎖。
      await withTimeout(inner, this.SYNC_TIMEOUT_MS, "SYNC_OVERALL_TIMEOUT");
    } catch (error) {
      if (error instanceof Error && error.message === "SYNC_OVERALL_TIMEOUT") {
        // inner 可能永不 settle（Twurple 請求無逾時），逾時就釋放
        // in-flight 讓下次重抓；舊 inner 若晚到寫入仍會清快取
        if (this.syncInFlight.get(streamerId) === inner) {
          this.syncInFlight.delete(streamerId);
        }
        logger.error(
          "RevenueService",
          `syncSubscriptionSnapshot overall timeout (${this.SYNC_TIMEOUT_MS}ms) for streamer ${hashLogId(streamerId)}`
        );
        // 整體逾時丟 TimeoutError，controller 以型別回 504
        throw new TimeoutError(
          `Subscription sync timed out after ${this.SYNC_TIMEOUT_MS}ms`,
          this.SYNC_TIMEOUT_MS
        );
      }
      throw error;
    }
  }

  private async _syncSubscriptionSnapshotInner(streamerId: string): Promise<void> {
    const streamer = await prisma.streamer.findUnique({
      where: { id: streamerId },
      include: {
        twitchTokens: {
          where: { ownerType: AccountType.STREAMER, status: TokenStatus.ACTIVE },
          orderBy: { updatedAt: "desc" },
          take: 1,
        },
      },
    });

    if (!streamer || streamer.twitchTokens.length === 0) {
      throw new TwitchReauthRequiredError("Streamer not found or no valid token", false);
    }

    const tokenData = streamer.twitchTokens[0];
    const broadcasterId = streamer.twitchUserId;

    // 呼叫 Twitch API 獲取訂閱資料 (使用 Twurple 自動刷新)
    const subscriptions = await this.fetchSubscriptionsWithTwurple(broadcasterId, tokenData);

    // 計算預估收益
    const estimatedRevenue =
      subscriptions.tier1 * REVENUE_SHARE.tier1 +
      subscriptions.tier2 * REVENUE_SHARE.tier2 +
      subscriptions.tier3 * REVENUE_SHARE.tier3;

    // 儲存或更新今日快照
    const today = startOfUtcDay(new Date());

    // 抓訂閱資料最長約 60 秒（且整體逾時後內部流程仍在
    // 背景跑），期間刪帳 commit 會先刪掉快照，晚到的 upsert 會把訂閱
    // 資料寫回匿名 streamer 列永久殘留。tx 內先鎖 streamer 資格，
    // 不合格靜默跳過。fetch 維持在 tx 外。
    let wroteSnapshot = false;
    await prisma.$transaction(
      async (tx) => {
        const eligible = await lockFollowOwnerEligible(tx, streamerId, "streamer");
        if (!eligible) {
          logger.info(
            "RevenueService",
            `syncSubscriptionSnapshot skipped: streamer no longer eligible (${hashLogId(streamerId)})`
          );
          return;
        }

        await tx.subscriptionSnapshot.upsert({
          where: {
            streamerId_snapshotDate: {
              streamerId,
              snapshotDate: today,
            },
          },
          create: {
            streamerId,
            snapshotDate: today,
            tier1Count: subscriptions.tier1,
            tier2Count: subscriptions.tier2,
            tier3Count: subscriptions.tier3,
            totalSubscribers: subscriptions.total,
            estimatedRevenue,
          },
          update: {
            tier1Count: subscriptions.tier1,
            tier2Count: subscriptions.tier2,
            tier3Count: subscriptions.tier3,
            totalSubscribers: subscriptions.total,
            estimatedRevenue,
          },
        });
        wroteSnapshot = true;
      },
      { maxWait: 6000, timeout: 15000 }
    );
    // 真正寫入後清快取，外層逾時也不漏（LU/KI 掛外層 promise 無效）
    if (wroteSnapshot) {
      // await 失效，避免與外層失效重疊讓 prewarm fill 被預標
      await cacheManager.deleteRevenueCache(streamerId);
    }
  }

  /**
   * 使用 Twurple 獲取訂閱資料 (支援自動刷新)
   * XR 拆分：client 取得、訂閱計數、錯誤分類各自成 private method，
   * await 順序與錯誤處理語意不變。
   */
  private async fetchSubscriptionsWithTwurple(
    broadcasterId: string,
    tokenData: import("../../types/twitch.types").TwitchTokenData
  ): Promise<SubscriptionCounts> {
    // getOrCreate 必須在 try 外：其丟出的 TwitchReauthRequiredError
    // statusCode 為 403，進了 try 會被分類 helper 誤判成權限不足
    const apiClient = await this.getOrCreateTwurpleApiClient(broadcasterId, tokenData);
    try {
      return await this.countSubscriptions(apiClient, broadcasterId);
    } catch (error: unknown) {
      this.throwClassifiedSubscriptionFetchError(error, broadcasterId);
    }
  }

  // 取得或建立 per-streamer ApiClient 快取，避免每次 sync 重建物件
  private async getOrCreateTwurpleApiClient(
    broadcasterId: string,
    tokenData: import("../../types/twitch.types").TwitchTokenData
  ): Promise<ApiClient> {
    // 使用型別安全的動態 import 載入 ES Module
    const { ApiClient } = await importTwurpleApi();

    // 直接從環境變數獲取 Twitch 憑證（避免動態載入模組的問題）
    const clientId = process.env.TWITCH_CLIENT_ID;
    const clientSecret = process.env.TWITCH_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      throw new Error("Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET environment variables");
    }

    const now = Date.now();
    this.cleanupTwurpleClients(now);

    // AAR：快取比對 refresh 明文指紋（比照 helix cache key），DB
    // 已被別路徑換新 refresh 時重建 provider，不沿用世代過時的
    // client 誤報重新登入；沿用模式明文不變、指紋不變照常重用。
    const refreshFingerprint = tokenData.refreshToken
      ? createHash("sha256").update(decryptToken(tokenData.refreshToken)).digest("hex")
      : null;
    const cachedClient = this.twurpleClients.get(broadcasterId);
    const shouldReuseClient =
      cachedClient &&
      cachedClient.tokenId === tokenData.id &&
      cachedClient.refreshFingerprint === refreshFingerprint &&
      now - cachedClient.lastUsedAt <= this.twurpleClientTtlMs;

    if (!shouldReuseClient) {
      if (cachedClient) {
        this.twurpleClients.delete(broadcasterId);
      }

      // 解密 Token
      const accessToken = decryptToken(tokenData.accessToken);
      const refreshToken = tokenData.refreshToken ? decryptToken(tokenData.refreshToken) : null;

      if (!refreshToken) {
        throw new TwitchReauthRequiredError("No refresh token available for revenue sync");
      }

      // WI（QUA-4）：onRefresh 落庫統一走工廠（欄位見 token-persistence；
      // 本路徑因此新增 status=ACTIVE/failureCount=0 寫入）
      const authProvider = await createRefreshingAuthProvider({
        clientId,
        clientSecret,
        tokenId: tokenData.id,
        owner: { streamerId: tokenData.streamerId, viewerId: tokenData.viewerId },
        logTag: "RevenueService",
        initialRefreshToken: refreshToken,
      });

      // addUserForToken 會打 token 驗證/刷新，包逾時
      // 401/403 比照 throwClassifiedSubscriptionFetchError 分類轉型別化錯誤，
      // 不讓佇列無謂重試
      try {
        await withTimeout(
          authProvider.addUserForToken(
            {
              accessToken,
              refreshToken,
              expiresIn: null,
              obtainmentTimestamp: 0,
            },
            ["channel:read:subscriptions"]
          ),
          15000,
          "Revenue addUserForToken timed out"
        );
      } catch (error: unknown) {
        const apiError = error as import("../../types/twitch.types").TwitchApiError;
        // 400（授權撤銷）比照 401 不重試；其餘錯誤訊息先遮罩，
        // 不讓含 client_secret/refresh_token 的 URL 進 BullMQ/Redis
        if (
          apiError.statusCode === 400 ||
          apiError.statusCode === 401 ||
          apiError.statusCode === 403
        ) {
          // 型別化錯誤取代文案子字串判斷，retryable 維持不重試
          throw apiError.statusCode === 403
            ? new TwitchPermissionDeniedError()
            : new TwitchReauthRequiredError(
                "Token invalid or missing required scope - please re-login",
                false
              );
        }
        if (error instanceof TimeoutError) throw error;
        throw new Error(
          redactSecrets(error instanceof Error ? error.message : "addUserForToken failed")
        );
      }

      const apiClient = new ApiClient({ authProvider });
      this.twurpleClients.set(broadcasterId, {
        authProvider,
        apiClient,
        tokenId: tokenData.id,
        refreshFingerprint,
        lastUsedAt: now,
      });
    }

    const cached = this.twurpleClients.get(broadcasterId) as {
      authProvider: unknown;
      apiClient: InstanceType<typeof ApiClient>;
      tokenId: string;
      refreshFingerprint: string | null;
      lastUsedAt: number;
    };
    cached.lastUsedAt = Date.now();
    return cached.apiClient;
  }

  // 計入一筆訂閱（排除實況主本人回 false，呼叫端據此跳過上限檢查）
  private tallySubscription(
    result: SubscriptionCounts,
    sub: { userId: string; tier: string },
    broadcasterId: string
  ): boolean {
    if (sub.userId === broadcasterId) return false; // 排除實況主本人
    result.total++;
    if (sub.tier === "1000") result.tier1++;
    else if (sub.tier === "2000") result.tier2++;
    else if (sub.tier === "3000") result.tier3++;
    return true;
  }

  // 使用 Paginator 獲取所有訂閱者並依 tier 計數
  private async countSubscriptions(
    apiClient: ApiClient,
    broadcasterId: string
  ): Promise<SubscriptionCounts> {
    const result: SubscriptionCounts = { total: 0, tier1: 0, tier2: 0, tier3: 0 };

    // 記憶體與超時保護：限制最大訂閱者數量和時間
    const startTime = Date.now();

    // 先嘗試快速方式：獲取第一頁來取得總數
    const firstPage = await withTimeout(
      apiClient.subscriptions.getSubscriptions(broadcasterId, { limit: 100 }),
      15000,
      "Revenue getSubscriptions timed out"
    );

    // 如果訂閱者很少，直接計算第一頁
    // 以 cursor 判斷是否抓完，不以筆數（不足100仍可能有下一頁）
    if (!firstPage.cursor) {
      for (const sub of firstPage.data) {
        this.tallySubscription(result, sub, broadcasterId);
      }
      return result;
    }

    const paginator = apiClient.subscriptions.getSubscriptionsPaginated(broadcasterId);

    // 手動逐頁 getNext 各自包 15s 逾時，for await 單頁卡住
    // 要等 undici 約 300 秒，MAX_TIME_MS 檢查也執行不到
    for (;;) {
      const page = await withTimeout(
        paginator.getNext(),
        15000,
        "Revenue getSubscriptions page timed out"
      );
      if (page.length === 0) break;
      for (const sub of page) {
        if (!this.tallySubscription(result, sub, broadcasterId)) continue;

        if (result.total >= SUBSCRIPTION_SYNC.MAX_SUBSCRIPTIONS) {
          logger.error("RevenueService", `訂閱者數量超過 ${SUBSCRIPTION_SYNC.MAX_SUBSCRIPTIONS}`);
          throw new SubscriptionLimitExceededError(
            `SUBSCRIPTION_LIMIT_EXCEEDED: Channel has more than ${SUBSCRIPTION_SYNC.MAX_SUBSCRIPTIONS} subscribers. Please contact support for enterprise solutions.`
          );
        }

        if (Date.now() - startTime > SUBSCRIPTION_SYNC.MAX_TIME_MS) {
          logger.error(
            "RevenueService",
            `同步超時 (${SUBSCRIPTION_SYNC.MAX_TIME_MS}ms)，目前已獲取 ${result.total} 筆`
          );
          // 總時長超限也可能是 Twitch 暫時變慢，丟 TimeoutError
          // 讓佇列退避重試；訂閱數超限仍 NonRetryable
          throw new TimeoutError(
            `SYNC_TIMEOUT: Subscription sync exceeded time limit. Retrieved ${result.total} subscriptions before timeout.`,
            SUBSCRIPTION_SYNC.MAX_TIME_MS
          );
        }
      }
    }

    return result;
  }

  // countSubscriptions 錯誤分類：權限/token 問題轉型別化錯誤，
  // 其餘遮罩訊息後拋出；兩路徑都清除快取的 client，下次重建
  private throwClassifiedSubscriptionFetchError(error: unknown, broadcasterId: string): never {
    // 處理權限不足或 Token 無效的情況
    const apiError = error as import("../../types/twitch.types").TwitchApiError;
    if (apiError.statusCode === 401 || apiError.statusCode === 403 || apiError.statusCode === 400) {
      logger.error(
        "RevenueService",
        `Permission error for ${hashLogId(broadcasterId)}: ${redactSecrets(apiError.message ?? "")}`
      );
      this.twurpleClients.delete(broadcasterId);
      // 401 多半是缺 scope 或 token 失效，不要誤報成
      // 需要 Affiliate；也不要因此把 token 標 invalid（同一 token 可能
      // 是聊天 bot / follow sync 在用的）。
      throw apiError.statusCode === 403
        ? new TwitchPermissionDeniedError()
        : new TwitchReauthRequiredError(
            apiError.statusCode === 401
              ? "Token invalid or missing required scope - please re-login"
              : "Token refresh failed - please re-login",
            false
          );
    }
    // 其餘錯誤訊息可能含 token query，遮罩後再拋（BullMQ 會存 failedReason）
    this.twurpleClients.delete(broadcasterId);
    if (error instanceof TimeoutError) throw error;
    // 型別化錯誤帶 retryable=false，與 NonRetryableError
    // 一樣原樣拋出，不可被下方遮罩包裝成一般 Error 而遺失型別
    if (isNonRetryableError(error)) throw error;
    if (error instanceof Error) {
      throw new Error(redactSecrets(error.message));
    }
    throw error;
  }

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

    // 使用快取（5 分鐘 TTL）
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueSubscriptions(streamerId, effectiveDays),
      async () => {
        // N 天視窗含今天共 N 個日曆日（往回 N-1 天），
        // 與其他統計口徑一致；舊寫法往回 N 天變 N+1 天
        const startDate = startOfUtcDay(addUtcDays(new Date(), -(effectiveDays - 1)));

        try {
          const snapshots = await this.withQueryTimeout(
            () =>
              prisma.$queryRaw<
                Array<{
                  snapshotDate: Date;
                  tier1Count: number;
                  tier2Count: number;
                  tier3Count: number;
                  totalSubscribers: number;
                  estimatedRevenue: number | null;
                }>
              >`
              SELECT
                "snapshotDate",
                "tier1Count",
                "tier2Count",
                "tier3Count",
                "totalSubscribers",
                "estimatedRevenue"
              FROM subscription_snapshots
              WHERE "streamerId" = ${streamerId}
                AND "snapshotDate" >= ${startDate.toISOString()}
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
          if ((error as Error).message === REVENUE_QUERY_TIMEOUT) {
            logger.error(
              "RevenueService",
              `getSubscriptionStats query timeout for streamer ${hashLogId(streamerId)}`
            );
          }
          throw error;
        }
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_SUBSCRIPTIONS]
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

    // 使用快取（5 分鐘 TTL）
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueBits(streamerId, effectiveDays),
      async () => {
        // N 天視窗含今天共 N 個日曆日（往回 N-1 天），
        // 與其他統計口徑一致；舊寫法往回 N 天變 N+1 天
        const startDate = startOfUtcDay(addUtcDays(new Date(), -(effectiveDays - 1)));
        const startDateKey = this.toDateKey(startDate);

        try {
          // 先刷新日聚合表，再從聚合表讀取，避免每次掃描 cheer_events
          // 重算也要在逾時保護內，否則卡住時請求會一直掛著、到不了 504。
          // 逾時包在鎖外面：鎖會等真正的 DB 查詢結束才放，後續請求不會疊加重算。
          await this.withQueryTimeout(() => this.ensureBitsDailyAggFresh(streamerId, startDateKey));

          const results = await this.withQueryTimeout(
            () =>
              prisma.$queryRaw<
                Array<{
                  date: string | Date;
                  totalBits: bigint | number;
                  eventCount: bigint | number;
                }>
              >`
              SELECT
                date,
                "totalBits",
                "eventCount"
              FROM cheer_daily_agg
              WHERE "streamerId" = ${streamerId}
                AND date >= ${startDateKey}
              ORDER BY date ASC
              LIMIT ${effectiveDays}
            `
          );

          return results.map((row) => ({
            date:
              row.date instanceof Date
                ? row.date.toISOString().split("T")[0]
                : String(row.date).split("T")[0],
            totalBits: Number(row.totalBits),
            estimatedRevenue: Number(row.totalBits) * BITS_TO_USD_RATE,
            eventCount: Number(row.eventCount),
          }));
        } catch (error) {
          // 逾時不再吞成 []，往上丟給 504
          if ((error as Error).message === REVENUE_QUERY_TIMEOUT) {
            logger.error(
              "RevenueService",
              `getBitsStats query timeout for streamer ${hashLogId(streamerId)}`
            );
          }
          throw error;
        }
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_BITS]
    );
  }

  /**
   * 獲取收益總覽（帶快取）
   * 優化：使用 $transaction 合併多次查詢
   */
  async getRevenueOverview(streamerId: string): Promise<RevenueOverview> {
    // 參數驗證
    if (!streamerId?.trim()) {
      throw new Error("Invalid streamerId");
    }

    // 使用快取（1 分鐘 TTL，因為是總覽資料需要較即時）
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
      if ((error as Error).message !== REVENUE_QUERY_TIMEOUT) {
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

  private loadRevenueOverview(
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
        const startOfMonthKey = this.toDateKey(startOfMonth);

        // 重算納入逾時保護（同 getBitsStats）
        await this.withQueryTimeout(() =>
          this.ensureBitsDailyAggFresh(streamerId, startOfMonthKey)
        );

        // 使用 Promise.all 平行查詢，避免 SQLite 事務鎖定
        const [latestSnapshot, bitsRows] = await this.withQueryTimeout(() =>
          Promise.all([
            prisma.subscriptionSnapshot.findFirst({
              where: { streamerId },
              orderBy: { snapshotDate: "desc" },
            }),
            prisma.$queryRaw<
              Array<{ totalBits: bigint | number | null; eventCount: bigint | number }>
            >`
              SELECT
                COALESCE(SUM("totalBits"), 0) as "totalBits",
                COALESCE(SUM("eventCount"), 0) as "eventCount"
              FROM cheer_daily_agg
              WHERE "streamerId" = ${streamerId}
                AND date >= ${startOfMonthKey}
            `,
          ])
        );

        const totalBits = Number(bitsRows[0]?.totalBits || 0);
        const bitsEventCount = Number(bitsRows[0]?.eventCount || 0);
        const bitsRevenue = totalBits * BITS_TO_USD_RATE;

        const subRevenue = latestSnapshot?.estimatedRevenue || 0;

        const payload = {
          subscriptions: {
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
          totalEstimatedRevenue: subRevenue + bitsRevenue,
        };

        return payload;
      },
      CacheTTL.SHORT,
      [`streamer:${streamerId}`, CacheTags.REVENUE_OVERVIEW],
      {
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
    limit: number = 10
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

    // 第 6 輪審查 VR（PERF-9）：原本每次彙總全歷史再逐人查最新名稱
    // （limit 上限 100 人 = 101 條查詢）且無快取。改一條 SQL：先以
    // twitchUserId 分組（改名不拆列）取前 limit 名，再 LATERAL 取每人
    // 最新名稱（語意同舊 findFirst：不濾 isAnonymous）；結果快取
    // 3 分鐘（CacheTTL.MEDIUM），tag 比照其他 revenue 查詢掛 streamer
    // tag，deleteRevenueCache / invalidateTag 都清得到。
    return cacheManager.getOrSetWithTags(
      CacheKeys.revenueTopSupporters(streamerId, limit),
      async () => {
        const rows = await prisma.$queryRaw<
          Array<{
            userName: string | null;
            totalBits: bigint | number;
            eventCount: bigint | number;
          }>
        >`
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
        `;
        return rows.map((row) => ({
          userName: row.userName || "Unknown",
          totalBits: Number(row.totalBits),
          eventCount: Number(row.eventCount),
        }));
      },
      CacheTTL.MEDIUM,
      [`streamer:${streamerId}`, CacheTags.REVENUE_TOP_SUPPORTERS]
    );
  }
}

export const revenueService = new RevenueService();
