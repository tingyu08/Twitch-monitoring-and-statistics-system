import { createHash } from "crypto";

import type { ApiClient } from "@twurple/api";

import { createRefreshingAuthProvider } from "../../services/twitch-auth-provider";
import { importTwurpleApi } from "../../utils/esm-import";
import { decryptToken } from "../../utils/crypto.utils";
import { redactSecrets } from "../../utils/logger";
import { TwitchPermissionDeniedError, TwitchReauthRequiredError } from "../../utils/errors";
import { TimeoutError, withTimeout } from "../../utils/timeout.utils";
import { readEnv } from "../../config/env-schema";
import type { TwurpleClientEntry } from "./revenue.types";

// AEE（rescore-2 #1）：自 revenue.service 拆出，行為與原版完全相同。
// per-streamer Twurple ApiClient 快取與清理 timer；facade 以 accessor
// 委派欄位讀寫（測試整包賦值 twurpleClients / 改 timer 行為不變）。
// timer callback 經 callbacks 回 facade this 分派，測試 spy 攔得到。

export interface RevenueTwurpleClientsCallbacks {
  cleanupTwurpleClients: (now: number) => void;
}

export class RevenueTwurpleClients {
  twurpleClients = new Map<string, TwurpleClientEntry>();
  // YF：改走 env-schema（寬鬆，非法退預設+啟動警告）；實例建立時讀取，時機不變。
  twurpleClientTtlMs = readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS");
  twurpleClientMaxEntries = readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES");
  twurpleCleanupIntervalMs = readEnv("REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS");
  twurpleCleanupTimer: NodeJS.Timeout | null = null;

  constructor(private readonly callbacks: RevenueTwurpleClientsCallbacks) {}

  startTwurpleCleanupTimer(): void {
    if (this.twurpleCleanupTimer) {
      return;
    }

    // YF：interval 已由 env-schema 保證 >0 且不溢位，舊 finite>0 守衛移除。
    this.twurpleCleanupTimer = setInterval(() => {
      this.callbacks.cleanupTwurpleClients(Date.now());
    }, this.twurpleCleanupIntervalMs);

    if (this.twurpleCleanupTimer.unref) {
      this.twurpleCleanupTimer.unref();
    }
  }

  cleanupTwurpleClients(now = Date.now()): void {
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

  // 取得或建立 per-streamer ApiClient 快取，避免每次 sync 重建物件
  async getOrCreateTwurpleApiClient(
    broadcasterId: string,
    tokenData: import("../../types/twitch.types").TwitchTokenData
  ): Promise<ApiClient> {
    // 使用型別安全的動態 import 載入 ES Module
    const { ApiClient } = await importTwurpleApi();

    // 直接從環境變數獲取 Twitch 憑證（避免動態載入模組的問題）
    const clientId = readEnv("TWITCH_CLIENT_ID");
    const clientSecret = readEnv("TWITCH_CLIENT_SECRET");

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
        // AES（#68）：無 refresh token 重試結果相同，標不可重試，
        // 否則每天重試到底並記 worker 失敗
        throw new TwitchReauthRequiredError("No refresh token available for revenue sync", false);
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

  deleteClient(broadcasterId: string): void {
    this.twurpleClients.delete(broadcasterId);
  }
}
