import type { ApiClient } from "@twurple/api";

import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { logger, redactSecrets } from "../../utils/logger";
import { hashLogId } from "../../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";
import { isNonRetryableError } from "../../utils/non-retryable-error";
import {
  SubscriptionLimitExceededError,
  TwitchPermissionDeniedError,
  TwitchReauthRequiredError,
} from "../../utils/errors";
import {
  isTimeoutWithCode,
  TimeoutError,
  TWURPLE_REQUEST_TIMEOUT_MS,
  withTimeout,
} from "../../utils/timeout.utils";
import { startOfUtcDay } from "../../utils/iso-date";
import { REVENUE_SHARE, SUBSCRIPTION_SYNC } from "../../config/revenue.config";
import { AccountType, TokenStatus } from "../../types/db-values";
import type { SubscriptionCounts } from "./revenue.types";
import type { RevenueTwurpleClients } from "./revenue-twurple-clients";
import { parseStoredScopes } from "../../utils/twitch-oauth.client";

// 自 revenue.service 拆出，行為與原版完全相同。
// 訂閱快照同步（in-flight 去重、整體逾時）與 Twurple 訂閱抓取/計數/
// 錯誤分類（與同目錄 subscription-sync.service.ts 的趨勢讀取不同）。
// client 快取直持元件實例。

export class RevenueSubscriptionSync {
  readonly SYNC_TIMEOUT_MS = 60000; // 60 seconds overall timeout
  // 同一 streamer 同步 in-flight 去重，逾時重試不重複抓取
  readonly syncInFlight = new Map<string, Promise<void>>();

  constructor(private readonly twurpleClients: RevenueTwurpleClients) {}

  /**
   * 同步訂閱快照到資料庫
   */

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
      // 統一 withTimeout；以專屬錯誤碼比對，
      // 不可只 instanceof TimeoutError——內層分頁逾時同型別，
      // 誤判會提前釋放 in-flight 鎖。
      await withTimeout(
        inner,
        this.SYNC_TIMEOUT_MS,
        "SYNC_OVERALL_TIMEOUT",
        "SYNC_OVERALL_TIMEOUT"
      );
    } catch (error) {
      if (isTimeoutWithCode(error, "SYNC_OVERALL_TIMEOUT")) {
        // inner 可能久未 settle（各 Twurple 請求雖包 15 秒逾時，
        // 分頁與重試仍可累積），逾時就釋放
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

  async _syncSubscriptionSnapshotInner(streamerId: string): Promise<void> {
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
    if (!tokenData) {
      throw new TwitchReauthRequiredError("Streamer not found or no valid token", false);
    }
    // scope 拆分後純觀眾 token 無訂閱權限：先檢查再呼叫，避免
    // twurple 丟無 statusCode 的一般錯誤被佇列當可重試反覆重試。
    // scopes 無法解析時照常嘗試（舊列可能未存實際值）。
    const grantedScopes = parseStoredScopes(tokenData.scopes);
    if (grantedScopes && !grantedScopes.includes("channel:read:subscriptions")) {
      throw new TwitchReauthRequiredError(
        "Missing channel:read:subscriptions scope - streamer authorization upgrade required",
        false
      );
    }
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

    // 抓訂閱資料約 50 秒內結束（首頁/分頁各 15 秒逾時、計數上限
    // 檢查 20 秒），外層 60 秒整體逾時不取消內部流程；期間刪帳
    // commit 會先刪掉快照，晚到的 upsert 會把訂閱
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
    // 真正寫入後清快取，外層逾時也不漏（掛外層 promise 無效）
    if (wroteSnapshot) {
      // await 失效，避免與外層失效重疊讓 prewarm fill 被預標
      await cacheManager.deleteRevenueCache(streamerId);
    }
  }

  /**
   * 使用 Twurple 獲取訂閱資料 (支援自動刷新)
   * 拆分：client 取得、訂閱計數、錯誤分類各自成 method，
   * await 順序與錯誤處理語意不變。
   */
  async fetchSubscriptionsWithTwurple(
    broadcasterId: string,
    tokenData: import("../../types/twitch.types").TwitchTokenData
  ): Promise<SubscriptionCounts> {
    // getOrCreate 必須在 try 外：其丟出的 TwitchReauthRequiredError
    // statusCode 為 403，進了 try 會被分類 helper 誤判成權限不足
    const apiClient = await this.twurpleClients.getOrCreateTwurpleApiClient(
      broadcasterId,
      tokenData
    );
    try {
      return await this.countSubscriptions(apiClient, broadcasterId);
    } catch (error: unknown) {
      this.throwClassifiedSubscriptionFetchError(error, broadcasterId);
    }
  }

  // 計入一筆訂閱（排除實況主本人回 false，呼叫端據此跳過上限檢查）
  tallySubscription(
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
  async countSubscriptions(
    apiClient: ApiClient,
    broadcasterId: string
  ): Promise<SubscriptionCounts> {
    const result: SubscriptionCounts = { total: 0, tier1: 0, tier2: 0, tier3: 0 };

    // 記憶體與超時保護：限制最大訂閱者數量和時間
    const startTime = Date.now();

    // 先嘗試快速方式：獲取第一頁來取得總數
    const firstPage = await withTimeout(
      apiClient.subscriptions.getSubscriptions(broadcasterId, { limit: 100 }),
      TWURPLE_REQUEST_TIMEOUT_MS,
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
        TWURPLE_REQUEST_TIMEOUT_MS,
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
  throwClassifiedSubscriptionFetchError(error: unknown, broadcasterId: string): never {
    // 處理權限不足或 Token 無效的情況
    const apiError = error as import("../../types/twitch.types").TwitchApiError;
    if (apiError.statusCode === 401 || apiError.statusCode === 403 || apiError.statusCode === 400) {
      logger.error(
        "RevenueService",
        `Permission error for ${hashLogId(broadcasterId)}: ${redactSecrets(apiError.message ?? "")}`
      );
      this.twurpleClients.deleteClient(broadcasterId);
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
    this.twurpleClients.deleteClient(broadcasterId);
    if (error instanceof TimeoutError) throw error;
    // 型別化錯誤帶 retryable=false，與 NonRetryableError
    // 一樣原樣拋出，不可被下方遮罩包裝成一般 Error 而遺失型別
    if (isNonRetryableError(error)) throw error;
    if (error instanceof Error) {
      throw new Error(redactSecrets(error.message));
    }
    throw error;
  }
}
