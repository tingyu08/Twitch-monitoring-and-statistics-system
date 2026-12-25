/**
 * Twurple Helix API Service
 *
 * 使用 @twurple/api 提供與 Twitch Helix API 的整合：
 * - 獲取用戶資訊
 * - 獲取頻道資訊
 * - 獲取直播狀態
 * - 獲取追蹤者數據
 */

import { createHash } from "crypto";
import type { ApiClient, HelixStream } from "@twurple/api";
import { prisma } from "../db/prisma";
import { encryptToken } from "../utils/crypto.utils";
import { twurpleAuthService } from "./twurple-auth.service";
import { hashLogId } from "../utils/log-hash";
import { logger, twurpleLoggerOptions } from "../utils/logger";
import { withTimeout } from "../utils/timeout.utils";
import { revokeRefreshedTokensAfterRowDeleted } from "./twitch-token-revocation";
import { importTwurpleApi, importTwurpleAuth } from "../utils/esm-import";
import { describeTwitchError, isAuthError } from "../utils/twitch-auth-error";
import { TokenStatus } from "../types/db-values";

// ========== 類型定義 ==========

export interface TwitchUser {
  id: string;
  login: string;
  displayName: string;
  type: string;
  broadcasterType: string;
  description: string;
  profileImageUrl: string;
  offlineImageUrl: string;
  createdAt: Date;
}

export interface TwitchStream {
  id: string;
  userId: string;
  userLogin: string;
  userName: string;
  gameId: string;
  gameName: string;
  type: string;
  title: string;
  viewerCount: number;
  startedAt: Date;
  language: string;
  thumbnailUrl: string;
  isMature: boolean;
}

export interface TwitchChannel {
  broadcasterId: string;
  broadcasterLogin: string;
  broadcasterName: string;
  broadcasterLanguage: string;
  gameId: string;
  gameName: string;
  title: string;
}

export interface TwitchChannelSnapshot {
  broadcasterId: string;
  broadcasterLogin: string;
  broadcasterName: string;
  profileImageUrl?: string; // TH
  gameName?: string;
  title?: string;
  isLive: boolean;
}

// Story 3.6: 用戶追蹤的頻道資訊
export interface FollowedChannel {
  broadcasterId: string;
  broadcasterLogin: string;
  broadcasterName: string;
  followedAt: Date;
}

/**
 * 追蹤清單的完整性狀態：
 * - complete：完整跑完分頁，清單可信，可用來刪除已退追的記錄。
 * - error：抓取中途失敗，清單不完整，絕對不能用來刪除。
 * - truncated：追蹤數超過 MAX_FOLLOWS 被截斷，清單已知不完整，不能用來刪除。
 */
export type FollowedChannelsStatus = "complete" | "error" | "truncated";

// Token 資訊介面（用於支援自動刷新）
export interface UserTokenInfo {
  accessToken: string;
  refreshToken: string;
  expiresAt?: Date | null;
  tokenId: string; // 用於更新資料庫
}

const MAX_FOLLOWS = 2000;

/** 將 Twurple 的直播物件轉成內部 TwitchStream 格式 */
type HelixUserLike = {
  id: string;
  name: string;
  displayName: string;
  type: string;
  broadcasterType: string;
  description: string;
  profilePictureUrl: string;
  offlinePlaceholderUrl: string;
  creationDate: Date;
};

function toTwitchUser(user: HelixUserLike): TwitchUser {
  return {
    id: user.id,
    login: user.name,
    displayName: user.displayName,
    type: user.type,
    broadcasterType: user.broadcasterType,
    description: user.description,
    profileImageUrl: user.profilePictureUrl,
    offlineImageUrl: user.offlinePlaceholderUrl,
    createdAt: user.creationDate,
  };
}

function toTwitchStream(stream: HelixStream): TwitchStream {
  return {
    id: stream.id,
    userId: stream.userId,
    userLogin: stream.userName,
    userName: stream.userDisplayName,
    gameId: stream.gameId,
    gameName: stream.gameName,
    type: stream.type,
    title: stream.title,
    viewerCount: stream.viewers,
    startedAt: stream.startDate,
    language: stream.language,
    thumbnailUrl: stream.thumbnailUrl,
    isMature: stream.isMature,
  };
}

// ========== 服務實作 ==========

class TwurpleHelixService {
  private apiClient: ApiClient | null = null;
  private readonly userApiClients = new Map<string, { apiClient: ApiClient; lastUsedAt: number }>();
  private readonly USER_API_CLIENT_CACHE_LIMIT = 50;

  private rememberUserApiClient(cacheKey: string, apiClient: ApiClient): ApiClient {
    this.userApiClients.delete(cacheKey);
    this.userApiClients.set(cacheKey, { apiClient, lastUsedAt: Date.now() });

    if (this.userApiClients.size > this.USER_API_CLIENT_CACHE_LIMIT) {
      const oldestKey = this.userApiClients.keys().next().value as string | undefined;
      if (oldestKey) {
        this.userApiClients.delete(oldestKey);
      }
    }

    return apiClient;
  }

  private getRememberedUserApiClient(cacheKey: string): ApiClient | null {
    const cached = this.userApiClients.get(cacheKey);
    if (!cached) {
      return null;
    }

    return this.rememberUserApiClient(cacheKey, cached.apiClient);
  }

  /**
   * 獲取或初始化 API Client
   * 使用 ESM 動態導入包裝器以支援 CommonJS 環境
   */
  private async getApiClient(): Promise<ApiClient> {
    if (!this.apiClient) {
      // 使用 ESM 包裝器導入（繞過 TypeScript 將 import 編譯為 require 的行為）
      const { ApiClient } = await importTwurpleApi();
      const authProvider = await twurpleAuthService.getAppAuthProvider();
      this.apiClient = new ApiClient({
        authProvider,
        logger: twurpleLoggerOptions("Twurple Helix"),
      });
      logger.info("Twurple Helix", "Twurple Helix API 客戶端初始化完成");
    }
    return this.apiClient;
  }

  // ========== 用戶相關 API ==========

  /**
   * 透過用戶名獲取用戶資訊
   */
  // 以下單次 Helix 呼叫加 15s 逾時，
  // Twurple 無請求逾時，半開連線會卡約 300 秒（undici headersTimeout）。
  async getUserByLogin(login: string): Promise<TwitchUser | null> {
    try {
      const api = await this.getApiClient();
      const user = await withTimeout(
        api.users.getUserByName(login),
        15000,
        "Helix getUserByName timed out"
      );
      if (!user) return null;

      return {
        id: user.id,
        login: user.name,
        displayName: user.displayName,
        type: user.type,
        broadcasterType: user.broadcasterType,
        description: user.description,
        profileImageUrl: user.profilePictureUrl,
        offlineImageUrl: user.offlinePlaceholderUrl,
        createdAt: user.creationDate,
      };
    } catch (error) {
      logger.error("Twurple Helix", `獲取用戶失敗: ${login}`, error);
      return null;
    }
  }

  /**
   * 透過用戶 ID 獲取用戶資訊
   */
  async getUserById(id: string): Promise<TwitchUser | null> {
    try {
      const api = await this.getApiClient();
      const user = await withTimeout(
        api.users.getUserById(id),
        15000,
        "Helix getUserById timed out"
      );
      if (!user) return null;

      return {
        id: user.id,
        login: user.name,
        displayName: user.displayName,
        type: user.type,
        broadcasterType: user.broadcasterType,
        description: user.description,
        profileImageUrl: user.profilePictureUrl,
        offlineImageUrl: user.offlinePlaceholderUrl,
        createdAt: user.creationDate,
      };
    } catch (error) {
      logger.error("Twurple Helix", `透過 ID 獲取用戶失敗: ${id}`, error);
      return null;
    }
  }

  /**
   * 批量獲取用戶資訊（嚴格版）：任一批失敗即 throw。
   * VU（ERR-2）：需要區分「帳號不存在」與「Twitch API 故障」的呼叫端
   * （channel-stats-sync 經 getChannelSnapshotsByIds）必須用這個版本，
   * 否則 API 全掛會被誤判成所有頻道查無資料。
   */
  async getUsersByIdsStrict(ids: string[]): Promise<TwitchUser[]> {
    if (ids.length === 0) return [];
    const api = await this.getApiClient();
    const users: TwitchUser[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = await withTimeout(
        api.users.getUsersByIds(ids.slice(i, i + 100)),
        15000,
        "Helix getUsersByIds timed out"
      );
      users.push(...batch.map(toTwitchUser));
    }
    return users;
  }

  /**
   * 批量獲取用戶資訊（寬容版）：單批失敗保留其餘批次、全失敗回空陣列。
   * 僅供不需要區分「失敗」與「不存在」的呼叫端（如 follow-sync）；
   * 會據此判定成敗的呼叫端改用 getUsersByIdsStrict。
   */
  async getUsersByIds(ids: string[]): Promise<TwitchUser[]> {
    if (ids.length === 0) return [];
    try {
      const api = await this.getApiClient();
      // 每 100 位分批，不截斷丟棄
      const users = [];
      let failedBatches = 0;
      for (let i = 0; i < ids.length; i += 100) {
        try {
          users.push(
            ...(await withTimeout(
              api.users.getUsersByIds(ids.slice(i, i + 100)),
              15000,
              "Helix getUsersByIds timed out"
            ))
          );
        } catch (batchError) {
          // 單批失敗保留已成功批次，不全有或全無
          failedBatches++;
          logger.warn("Twurple Helix", `getUsersByIds 批次失敗（offset ${i}）`, batchError);
        }
      }
      if (failedBatches > 0) {
        logger.warn(
          "Twurple Helix",
          `getUsersByIds ${failedBatches} 批失敗，回傳其餘 ${users.length} 位`
        );
      }

      return users.map(toTwitchUser);
    } catch (error) {
      logger.error("Twurple Helix", "批量獲取用戶失敗", error);
      return [];
    }
  }

  // ========== 頻道相關 API ==========

  /**
   * 獲取頻道資訊
   */
  async getChannelInfo(broadcasterId: string): Promise<TwitchChannel | null> {
    try {
      const api = await this.getApiClient();
      const channel = await withTimeout(
        api.channels.getChannelInfoById(broadcasterId),
        15000,
        "Helix getChannelInfoById timed out"
      );
      if (!channel) return null;

      return {
        broadcasterId: channel.id,
        broadcasterLogin: channel.name,
        broadcasterName: channel.displayName,
        broadcasterLanguage: channel.language,
        gameId: channel.gameId,
        gameName: channel.gameName,
        title: channel.title,
      };
    } catch (error) {
      // broadcasterId 以 hashLogId 記錄，不寫明文
      logger.error("Twurple Helix", `獲取頻道資訊失敗: ${hashLogId(broadcasterId)}`, error);
      return null;
    }
  }

  // ========== 直播相關 API ==========

  /**
   * 獲取直播狀態
   */
  async getStream(userId: string): Promise<TwitchStream | null> {
    try {
      const api = await this.getApiClient();
      const stream = await withTimeout(
        api.streams.getStreamByUserId(userId),
        15000,
        "Helix getStreamByUserId timed out"
      );
      if (!stream) return null;

      return {
        id: stream.id,
        userId: stream.userId,
        userLogin: stream.userName,
        userName: stream.userDisplayName,
        gameId: stream.gameId,
        gameName: stream.gameName,
        type: stream.type,
        title: stream.title,
        viewerCount: stream.viewers,
        startedAt: stream.startDate,
        language: stream.language,
        thumbnailUrl: stream.thumbnailUrl,
        isMature: stream.isMature,
      };
    } catch (error) {
      // 錯誤關聯改用 hashLogId 短 hash
      logger.error("Twurple Helix", `獲取直播狀態失敗: user=${hashLogId(userId)}`, error);
      return null;
    }
  }

  /**
   * 批量獲取直播狀態（嚴格版）：失敗時 throw，由呼叫端決定如何處理。
   * 注意：不要把失敗吞掉回傳空陣列——呼叫端會把「查不到」誤認為「離線」，
   * 進而結束進行中的直播 session。
   */
  async getStreamsByUserIdsStrict(userIds: string[]): Promise<TwitchStream[]> {
    if (userIds.length === 0) return [];

    const api = await this.getApiClient();
    const allStreams: TwitchStream[] = [];

    for (let i = 0; i < userIds.length; i += 100) {
      const chunk = userIds.slice(i, i + 100);
      // Twurple 無請求逾時，Helix 不回應會卡住
      // update-live-status 整輪（undici 預設約 300 秒）；逾時當整批失敗
      const streams = await withTimeout(
        api.streams.getStreamsByUserIds(chunk),
        15000,
        "Helix getStreamsByUserIds timed out"
      );
      allStreams.push(...streams.map(toTwitchStream));
    }

    return allStreams;
  }

  /**
   * 批量獲取直播狀態（寬容版）：失敗時回傳空陣列。
   * 僅供不需要區分「失敗」與「離線」的呼叫端使用（例如純顯示用途）；
   * 任何會據此寫入狀態或結束 session 的呼叫端都必須改用 Strict 版。
   */
  async getStreamsByUserIds(userIds: string[]): Promise<TwitchStream[]> {
    try {
      return await this.getStreamsByUserIdsStrict(userIds);
    } catch (error) {
      logger.error("Twurple Helix", "批量獲取直播狀態失敗", error);
      return [];
    }
  }

  /**
   * 檢查頻道是否在線
   */
  async isChannelLive(userId: string): Promise<boolean> {
    const stream = await this.getStream(userId);
    return stream !== null && stream.type === "live";
  }

  // ========== 追蹤者相關 API ==========

  /**
   * 獲取頻道追蹤者數量
   * 注意：使用 App Access Token 只能獲取公開的追蹤者數據
   */
  async getFollowerCount(broadcasterId: string): Promise<number> {
    try {
      const api = await this.getApiClient();
      const result = await withTimeout(
        api.channels.getChannelFollowerCount(broadcasterId),
        15000,
        "Helix getChannelFollowerCount timed out"
      );
      return result;
    } catch (error) {
      // broadcasterId 以 hashLogId 記錄，不寫明文
      logger.error("Twurple Helix", `獲取追蹤者數量失敗: ${hashLogId(broadcasterId)}`, error);
      return 0;
    }
  }

  // ========== Story 3.6: 用戶追蹤頻道 ==========

  /**
   * 獲取用戶追蹤的頻道列表 (使用分頁)
   * 需要 user:read:follows scope
   * @param userId Twitch User ID
   * @param userAccessToken 用戶的 Access Token (需有 user:read:follows scope) - 已棄用，請使用 tokenInfo
   * @param tokenInfo 完整的 Token 資訊（支援自動刷新）
   */
  private async getFollowedChannelsApiClient(
    userId: string,
    userAccessToken?: string,
    tokenInfo?: UserTokenInfo
  ): Promise<ApiClient> {
    let api: ApiClient;

    if (tokenInfo) {
      // cache key 加 token 指紋，重新授權/別處 refresh
      // 後不要一直用舊憑證的 ApiClient。
      const tokenFingerprint = createHash("sha256")
        .update(tokenInfo.refreshToken)
        .digest("hex")
        .slice(0, 16);
      const cacheKey = `token:${tokenInfo.tokenId}:${tokenFingerprint}`;
      const cachedClient = this.getRememberedUserApiClient(cacheKey);
      if (cachedClient) {
        return cachedClient;
      }

      const { ApiClient } = await importTwurpleApi();
      const { RefreshingAuthProvider } = await importTwurpleAuth();
      const clientId = twurpleAuthService.getClientId();
      const clientSecret = twurpleAuthService.getClientSecret();

      const authProvider = new RefreshingAuthProvider({
        clientId,
        clientSecret,
      });

      authProvider.onRefresh(
        async (
          _userId: string,
          newTokenData: import("../types/twitch.types").TwurpleRefreshCallbackData
        ) => {
          // info log 不帶 userId，只留 TokenID
          logger.info("Twurple Helix", `Token 已自動刷新 (TokenID: ${tokenInfo.tokenId})`);

          try {
            const updated = await prisma.twitchToken.updateMany({
              where: { id: tokenInfo.tokenId },
              data: {
                accessToken: encryptToken(newTokenData.accessToken),
                refreshToken: newTokenData.refreshToken
                  ? encryptToken(newTokenData.refreshToken)
                  : undefined,
                expiresAt: newTokenData.expiresIn
                  ? new Date(Date.now() + newTokenData.expiresIn * 1000)
                  : null,
                status: TokenStatus.ACTIVE,
                failureCount: 0,
                lastValidatedAt: new Date(),
              },
            });
            if (updated.count === 0) {
              // 列已被登出/刪帳刪除，撤銷新 token 並清快取 client
              this.userApiClients.delete(cacheKey);
              await revokeRefreshedTokensAfterRowDeleted(
                newTokenData.accessToken,
                newTokenData.refreshToken,
                { twitchUserId: userId }
              );
            }
          } catch (dbError) {
            logger.error("Twurple Helix", `Token 刷新後更新資料庫失敗`, dbError);
          }
        }
      );

      // 之前沒有註冊刷新失敗回調，觀眾撤銷授權後 token 要等
      // 隔天驗證排程才標 invalid，期間每輪 follow-sync 都用同一個死掉的
      // ApiClient 打 API 噴 ERROR。auth 類錯誤（400/401）立即標 invalid
      // （follow-sync 只挑 active token）並清掉快取的 ApiClient；其他錯誤
      // （網路/5xx）只清快取，下一輪重建 provider 再試。
      authProvider.onRefreshFailure(async (_userId: string, error: Error) => {
        this.userApiClients.delete(cacheKey);
        if (!isAuthError(error)) {
          logger.warn(
            "Twurple Helix",
            `Token 刷新失敗（非 auth 錯誤，下輪重試）TokenID: ${tokenInfo.tokenId}`,
            // 原始 Error 會帶 client_secret/refresh_token，只記 name/statusCode
            describeTwitchError(error)
          );
          return;
        }
        try {
          await prisma.twitchToken.update({
            where: { id: tokenInfo.tokenId },
            data: { status: TokenStatus.INVALID },
          });
          logger.warn(
            "Twurple Helix",
            `Token 刷新 auth 失敗，已標記為 invalid（TokenID: ${tokenInfo.tokenId}）`
          );
        } catch (dbError) {
          logger.error("Twurple Helix", `標記 token ${tokenInfo.tokenId} 為 invalid 失敗`, dbError);
        }
      });

      // addUserForToken 會打 token 驗證/刷新（網路請求），比照
      // ON 包 15s 逾時，否則半開連線照樣卡住 sync 並行槽約 300 秒；
      // 逾時由 iterateFollowedChannels 外層 catch 回 "error"。
      try {
        await withTimeout(
          authProvider.addUserForToken(
            {
              accessToken: tokenInfo.accessToken,
              refreshToken: tokenInfo.refreshToken,
              expiresIn: tokenInfo.expiresAt
                ? Math.floor((tokenInfo.expiresAt.getTime() - Date.now()) / 1000)
                : null,
              obtainmentTimestamp: Date.now(),
            },
            ["user:read:follows"]
          ),
          15000,
          "Helix addUserForToken timed out"
        );
      } catch (error) {
        // addUserForToken 刷新失敗不觸發 onRefreshFailure，
        // auth 錯誤在此直接標 invalid
        if (isAuthError(error)) {
          await prisma.twitchToken
            .updateMany({ where: { id: tokenInfo.tokenId }, data: { status: TokenStatus.INVALID } })
            .catch((): undefined => undefined);
        }
        throw error;
      }

      return this.rememberUserApiClient(
        cacheKey,
        new ApiClient({
          authProvider,
          logger: twurpleLoggerOptions("Twurple Helix"),
        })
      );
    }

    if (userAccessToken) {
      const cacheKey = `legacy:${userId}:${userAccessToken.slice(0, 16)}`;
      const cachedClient = this.getRememberedUserApiClient(cacheKey);
      if (cachedClient) {
        return cachedClient;
      }

      const { ApiClient } = await importTwurpleApi();
      const { StaticAuthProvider } = await importTwurpleAuth();
      const clientId = twurpleAuthService.getClientId();
      const authProvider = new StaticAuthProvider(clientId, userAccessToken);
      api = this.rememberUserApiClient(
        cacheKey,
        new ApiClient({
          authProvider,
          logger: twurpleLoggerOptions("Twurple Helix"),
        })
      );
      logger.debug("Twurple Helix", `使用 StaticAuthProvider（不支援自動刷新）`);
      return api;
    }

    return this.getApiClient();
  }

  /**
   * 逐頁取得使用者追蹤的頻道（async generator）。
   * 回傳值是清單的完整性狀態：完整跑完為 "complete"；
   * 抓取中途失敗為 "error"；超過 MAX_FOLLOWS 被截斷為 "truncated"。
   * 呼叫端絕對不能用不完整的清單來刪除既有追蹤記錄。
   * 注意：for await 會忽略回傳值，要拿狀態請用 yield* 包裝或手動驅動 iterator。
   */
  async *iterateFollowedChannels(
    userId: string,
    userAccessToken?: string,
    tokenInfo?: UserTokenInfo
  ): AsyncGenerator<FollowedChannel, FollowedChannelsStatus, void> {
    try {
      const api = await this.getFollowedChannelsApiClient(userId, userAccessToken, tokenInfo);
      const paginator = api.channels.getFollowedChannelsPaginated(userId);

      let count = 0;
      // 手動逐頁 getNext 各自包 15s 逾時，for await 無法對單頁
      // 設逾時，一頁卡住會佔住 sync-user-follows 並行槽約 300 秒；
      // 逾時 throw 由外層 catch 回 "error"，不誤刪追蹤。
      for (;;) {
        const page = await withTimeout(
          paginator.getNext(),
          15000,
          "Helix getFollowedChannels page timed out"
        );
        if (page.length === 0) break;
        for (const follow of page) {
          yield {
            broadcasterId: follow.broadcasterId,
            broadcasterLogin: follow.broadcasterName.toLowerCase(),
            broadcasterName: follow.broadcasterDisplayName,
            followedAt: follow.followDate,
          };

          count += 1;
          if (count >= MAX_FOLLOWS) {
            // userId 以 hashLogId 短 hash 記錄
            logger.warn(
              "Twurple Helix",
              `用戶追蹤數量超過 ${MAX_FOLLOWS}，已截斷 (user=${hashLogId(userId)})`
            );
            return "truncated";
          }
        }
      }

      // 成功事件不帶 userId
      logger.info("Twurple Helix", `已獲取 ${count} 個追蹤頻道`);
      return "complete";
    } catch (error) {
      // 使用者 provider 刷新失敗會從這裡冒出，只記 name/statusCode
      // userId 以 hashLogId 短 hash 記錄
      logger.error(
        "Twurple Helix",
        `獲取用戶追蹤列表失敗: user=${hashLogId(userId)}`,
        describeTwitchError(error)
      );
      return "error";
    }
  }

  /**
   * 一次取得使用者追蹤的全部頻道，並回報清單是否完整。
   * 只有 status 為 "complete" 時，清單才能用來刪除已退追的記錄。
   */
  async getFollowedChannels(
    userId: string,
    userAccessToken?: string,
    tokenInfo?: UserTokenInfo
  ): Promise<{ items: FollowedChannel[]; status: FollowedChannelsStatus }> {
    const items: FollowedChannel[] = [];
    // 預設為 error：消費端中途 break 或 throw 時，yield* 會被中斷而拿不到回傳值
    // （yield* 回傳 undefined），此時清單一定不完整，必須當成 error 處理。
    let status: FollowedChannelsStatus = "error";
    const inner = this.iterateFollowedChannels(userId, userAccessToken, tokenInfo);
    async function* tracked(): AsyncGenerator<FollowedChannel, void, void> {
      status = (yield* inner) ?? "error";
    }
    for await (const follow of tracked()) {
      items.push(follow);
    }
    return { items, status };
  }

  async getChannelSnapshotsByIds(userIds: string[]): Promise<TwitchChannelSnapshot[]> {
    if (userIds.length === 0) return [];

    const normalizedIds = Array.from(new Set(userIds.filter((id) => id.length > 0)));
    const snapshotsByUserId = new Map<string, TwitchChannelSnapshot>();

    // VU（ERR-2）：users 用嚴格版往外丟錯，讓呼叫端把 API 故障計 failed，
    // 不再與「帳號不存在」混為一談；streams 僅供 isLive 顯示，維持寬容版。
    for (let i = 0; i < normalizedIds.length; i += 100) {
      const chunk = normalizedIds.slice(i, i + 100);
      const [users, streams] = await Promise.all([
        this.getUsersByIdsStrict(chunk),
        this.getStreamsByUserIds(chunk),
      ]);

      const streamByUserId = new Map(streams.map((stream) => [stream.userId, stream]));

      for (const user of users) {
        const stream = streamByUserId.get(user.id);
        snapshotsByUserId.set(user.id, {
          broadcasterId: user.id,
          broadcasterLogin: user.login,
          broadcasterName: user.displayName,
          profileImageUrl: user.profileImageUrl,
          gameName: stream?.gameName,
          title: stream?.title,
          isLive: stream?.type === "live",
        });
      }
    }

    return normalizedIds
      .map((id) => snapshotsByUserId.get(id))
      .filter((snapshot): snapshot is TwitchChannelSnapshot => Boolean(snapshot));
  }

  // ========== 健康檢查 ==========

  /**
   * 測試 API 連接
   */
  async healthCheck(): Promise<boolean> {
    try {
      // 嘗試獲取 Twitch 官方帳號來驗證連接
      const user = await this.getUserByLogin("twitch");
      return user !== null;
    } catch {
      return false;
    }
  }

  /**
   * 獲取服務狀態
   */
  getStatus() {
    return {
      initialized: !!this.apiClient,
      authStatus: twurpleAuthService.getStatus(),
    };
  }
}

// 單例模式
export const twurpleHelixService = new TwurpleHelixService();
