/**
 * Twurple Auth Service
 *
 * 使用 @twurple/auth 統一管理 Twitch OAuth Token：
 * - App Access Token (用於公開 API)
 *
 * 第 6 輪審查 NY：移除 createUserAuthProvider 等整組 user provider 死碼
 * （正式程式碼無呼叫者，chat 與 Helix follow-sync 各自建
 * RefreshingAuthProvider 並自行註冊 onRefreshFailure），連帶 admin
 * token 統計的 activeProviders/activeUserIds 假欄位（永遠 0/[]）一併移除。
 */

import type { AppTokenAuthProvider } from "@twurple/auth";
import { readEnv } from "../config/env-schema";
import { logger } from "../utils/logger";
import { importTwurpleAuth } from "../utils/esm-import";

class TwurpleAuthService {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private appAuthProvider: AppTokenAuthProvider | null = null;

  constructor() {
    this.clientId = readEnv("TWITCH_CLIENT_ID") ?? "";
    this.clientSecret = readEnv("TWITCH_CLIENT_SECRET") ?? "";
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
    };
  }
}

// 單例模式
export const twurpleAuthService = new TwurpleAuthService();
