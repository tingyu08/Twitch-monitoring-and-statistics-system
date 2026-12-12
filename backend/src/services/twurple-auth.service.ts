/**
 * Twurple Auth Service
 *
 * 使用 @twurple/auth 統一管理 Twitch OAuth Token：
 * - App Access Token (用於公開 API)
 * - User Access Token (用於用戶相關 API)
 * - Token 失效自動標記
 */

import type { AppTokenAuthProvider, RefreshingAuthProvider, AccessToken } from "@twurple/auth";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import { importTwurpleAuth } from "../utils/dynamic-import";
import { describeTwitchError } from "../utils/twitch-auth-error";

// ========== 類型定義 ==========

interface TokenData {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  obtainmentTimestamp: number;
}

type TokenFailureCallback = (
  userId: string,
  error: Error,
  reason: "refresh_failed" | "invalid_token" | "revoked"
) => Promise<void>;

// ========== 服務實作 ==========

class TwurpleAuthService {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private appAuthProvider: AppTokenAuthProvider | null = null;
  private userAuthProviders: Map<string, RefreshingAuthProvider> = new Map();
  private readonly maxUserProviders = Number(process.env.MAX_TWURPLE_USER_PROVIDERS || 50);
  private onTokenFailure: TokenFailureCallback | null = null;

  private touchUserProvider(userId: string, provider: RefreshingAuthProvider): void {
    this.userAuthProviders.delete(userId);
    this.userAuthProviders.set(userId, provider);

    if (this.userAuthProviders.size > this.maxUserProviders) {
      const oldestUserId = this.userAuthProviders.keys().next().value as string | undefined;
      if (oldestUserId) {
        this.userAuthProviders.delete(oldestUserId);
        logger.warn("Twurple Auth", `Evicted stale user auth provider: ${oldestUserId}`);
      }
    }
  }

  constructor() {
    this.clientId = process.env.TWITCH_CLIENT_ID || "";
    this.clientSecret = process.env.TWITCH_CLIENT_SECRET || "";
  }

  /**
   * 設定 Token 失敗回調（用於標記 Token 狀態）
   */
  setOnTokenFailure(callback: TokenFailureCallback): void {
    this.onTokenFailure = callback;
  }

  /**
   * 檢查是否有有效的憑證
   */
  hasCredentials(): boolean {
    return !!(this.clientId && this.clientSecret);
  }

  /**
   * 獲取 App Auth Provider (用於公開 API)
   */
  async getAppAuthProvider(): Promise<AppTokenAuthProvider> {
    if (!this.appAuthProvider) {
      if (!this.hasCredentials()) {
        throw new Error("Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET");
      }
      const { AppTokenAuthProvider } = await importTwurpleAuth();
      this.appAuthProvider = new AppTokenAuthProvider(this.clientId, this.clientSecret);
      logger.info("Twurple Auth", "App Auth Provider initialized");
    }
    return this.appAuthProvider;
  }

  /**
   * 為特定用戶建立 Refreshing Auth Provider
   * @param userId Twitch 用戶 ID
   * @param tokenData 用戶的 Token 資料
   * @param onRefresh 當 Token 刷新時的回調（用於保存新 Token）
   */
  async createUserAuthProvider(
    userId: string,
    tokenData: TokenData,
    onRefresh?: (userId: string, newTokenData: TokenData) => Promise<void>
  ): Promise<RefreshingAuthProvider> {
    const { RefreshingAuthProvider } = await importTwurpleAuth();

    const authProvider = new RefreshingAuthProvider({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });

    // 設定初始 Token
    authProvider.addUser(
      userId,
      {
        accessToken: tokenData.accessToken,
        refreshToken: tokenData.refreshToken,
        expiresIn: tokenData.expiresIn,
        obtainmentTimestamp: tokenData.obtainmentTimestamp,
      },
      ["chat"]
    );

    // 設定 Token 刷新成功回調
    if (onRefresh) {
      // 更新 Token 回調（刷新成功）
      authProvider.onRefresh(async (userId: string, newTokenData: AccessToken) => {
        // 第 6 輪審查 DP：info log 不帶 userId，只記事件
        logger.info("Twurple Auth", "Token refreshed");
        await onRefresh(userId, {
          accessToken: newTokenData.accessToken,
          refreshToken: newTokenData.refreshToken,
          expiresIn: newTokenData.expiresIn ?? null,
          obtainmentTimestamp: newTokenData.obtainmentTimestamp,
        });
      });
    }

    // 更新 Token 失敗回調（刷新失敗）
    authProvider.onRefreshFailure(async (userId: string, error: Error) => {
      // 第 6 輪審查 DK：原始 Error 會帶 client_secret/refresh_token，只記 name/statusCode
      // 第 6 輪審查 DP：錯誤關聯改用 hashLogId 短 hash，不記 userId 明文
      logger.error(
        "Twurple Auth",
        `Token refresh failed for user=${hashLogId(userId)}`,
        describeTwitchError(error)
      );

      // 判斷失敗原因
      const errorMessage = error.message.toLowerCase();
      let reason: "refresh_failed" | "invalid_token" | "revoked" = "refresh_failed";

      if (errorMessage.includes("invalid") || errorMessage.includes("unauthorized")) {
        reason = "invalid_token";
      } else if (errorMessage.includes("revoked") || errorMessage.includes("access denied")) {
        reason = "revoked";
      }

      // 觸發失敗回調
      if (this.onTokenFailure) {
        try {
          await this.onTokenFailure(userId, error, reason);
        } catch (callbackError) {
          logger.error("Twurple Auth", "Failed to execute token failure callback", callbackError);
        }
      }

      // 移除失效的 Provider
      this.userAuthProviders.delete(userId);
    });

    this.touchUserProvider(userId, authProvider);
    return authProvider;
  }

  /**
   * 獲取已存在的用戶 Auth Provider
   */
  getUserAuthProvider(userId: string): RefreshingAuthProvider | null {
    const provider = this.userAuthProviders.get(userId) || null;
    if (provider) {
      this.touchUserProvider(userId, provider);
    }
    return provider;
  }

  /**
   * 移除用戶的 Auth Provider
   */
  removeUserAuthProvider(userId: string): void {
    this.userAuthProviders.delete(userId);
  }

  /**
   * 獲取 Client ID
   */
  getClientId(): string {
    return this.clientId;
  }

  /**
   * 獲取 Client Secret
   */
  getClientSecret(): string {
    return this.clientSecret;
  }

  /**
   * 獲取服務狀態
   */
  getStatus() {
    return {
      hasCredentials: this.hasCredentials(),
      appProviderInitialized: !!this.appAuthProvider,
      userProviderCount: this.userAuthProviders.size,
    };
  }

  /**
   * 檢查用戶是否有活躍的 Auth Provider
   */
  hasActiveProvider(userId: string): boolean {
    return this.userAuthProviders.has(userId);
  }

  /**
   * 獲取所有活躍的用戶 ID
   */
  getActiveUserIds(): string[] {
    return Array.from(this.userAuthProviders.keys());
  }
}

// 單例模式
export const twurpleAuthService = new TwurpleAuthService();
