/**
 * Unified Twitch Service
 *
 * 統一封裝所有 Twitch 相關服務（使用 Twurple）：
 * - @twurple/chat (聊天監聽)
 * - @twurple/api (Helix API)
 *
 * 提供高階 API 給業務層使用
 */

import { twurpleChatService } from "./twitch-chat.service";
import { twurpleHelixService } from "./twitch-helix.service";
import type { TwitchChannelSnapshot } from "./twitch-helix.service";
// ARC-2 例外：initialize() 啟動 auto-join 排程屬啟動編排，搬到 server 會改 initialize 語意。
// eslint-disable-next-line no-restricted-imports
import { autoJoinLiveChannelsJob } from "../jobs/auto-join-live-channels.job";
import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";

// ========== 類型定義 ==========

export interface ChannelInfo {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string;
  isLive: boolean;
  currentGame?: string;
  streamTitle?: string;
  viewerCount?: number;
  followerCount: number;
}

// ========== 服務實作 ==========

export class UnifiedTwitchService {
  private channelInfoByIdCache = new Map<
    string,
    { value: ChannelInfo | null; expiresAt: number }
  >();
  private cacheCleanupTimer: NodeJS.Timeout | null = null;
  private readonly channelInfoByIdTtlMs = readEnv("CHANNEL_INFO_BY_ID_TTL_MS");
  private readonly channelInfoByIdMaxEntries = readEnv("CHANNEL_INFO_BY_ID_MAX_ENTRIES");
  private readonly channelInfoByIdCleanupIntervalMs = 60000;
  private lastChannelInfoCleanupAt = 0;

  private setChannelInfoCache(
    twitchId: string,
    value: ChannelInfo | null,
    expiresAt: number
  ): void {
    this.channelInfoByIdCache.set(twitchId, { value, expiresAt });
    this.cleanupChannelInfoCacheIfNeeded();
  }

  private cleanupChannelInfoCacheIfNeeded(force = false): void {
    const now = Date.now();
    if (
      !force &&
      this.channelInfoByIdCache.size <= this.channelInfoByIdMaxEntries &&
      now - this.lastChannelInfoCleanupAt < this.channelInfoByIdCleanupIntervalMs
    ) {
      return;
    }

    this.lastChannelInfoCleanupAt = now;

    for (const [key, entry] of this.channelInfoByIdCache) {
      if (entry.expiresAt <= now) {
        this.channelInfoByIdCache.delete(key);
      }
    }

    while (this.channelInfoByIdCache.size > this.channelInfoByIdMaxEntries) {
      const oldestKey = this.channelInfoByIdCache.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.channelInfoByIdCache.delete(oldestKey);
    }
  }

  // ========== 初始化 ==========

  private startCacheCleanup(): void {
    if (this.cacheCleanupTimer) {
      return;
    }

    this.cacheCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.channelInfoByIdCache) {
        if (entry.expiresAt <= now) {
          this.channelInfoByIdCache.delete(key);
        }
      }
    }, 60_000);

    if (this.cacheCleanupTimer.unref) {
      this.cacheCleanupTimer.unref();
    }
  }

  /**
   * 初始化所有 Twitch 服務
   */
  async initialize(): Promise<void> {
    logger.info("Twitch Service", "正在初始化統一 Twitch 服務（Twurple）...");

    this.startCacheCleanup();

    // 初始化聊天服務
    await twurpleChatService.initialize();

    // 測試 Helix API
    const helixHealthy = await twurpleHelixService.healthCheck();
    if (helixHealthy) {
      logger.info("Twitch Service", "Helix API 連線正常（Twurple）");
    } else {
      logger.warn("Twitch Service", "Helix API 連線失敗，部分功能可能無法使用");
    }

    // 啟動排程任務
    autoJoinLiveChannelsJob.start();

    logger.info("Twitch Service", "統一 Twitch 服務初始化完成（Twurple）");
  }

  // ========== 頻道資訊 ==========

  async getChannelInfoByIds(twitchIds: string[]): Promise<Map<string, ChannelInfo>> {
    if (twitchIds.length === 0) {
      return new Map();
    }

    const now = Date.now();
    const result = new Map<string, ChannelInfo>();
    const missing = new Set<string>();

    for (const twitchId of new Set(twitchIds)) {
      const cached = this.channelInfoByIdCache.get(twitchId);
      if (cached && cached.expiresAt > now && cached.value) {
        result.set(twitchId, cached.value);
        continue;
      }

      if (cached && cached.expiresAt <= now) {
        this.channelInfoByIdCache.delete(twitchId);
      }

      missing.add(twitchId);
    }

    if (missing.size === 0) {
      return result;
    }

    const missingIds = Array.from(missing);
    const snapshots = await twurpleHelixService.getChannelSnapshotsByIds(missingIds);
    const snapshotById = new Map<string, TwitchChannelSnapshot>(
      snapshots.map((snapshot) => [snapshot.broadcasterId, snapshot])
    );

    for (const twitchId of missingIds) {
      const snapshot = snapshotById.get(twitchId);

      if (!snapshot) {
        this.setChannelInfoCache(twitchId, null, now + Math.min(this.channelInfoByIdTtlMs, 10000));
        continue;
      }

      const payload: ChannelInfo = {
        id: snapshot.broadcasterId,
        login: snapshot.broadcasterLogin,
        displayName: snapshot.broadcasterName,
        avatarUrl: snapshot.profileImageUrl || "", // TH
        isLive: snapshot.isLive,
        currentGame: snapshot.gameName,
        streamTitle: snapshot.title,
        followerCount: 0,
      };

      this.setChannelInfoCache(twitchId, payload, now + this.channelInfoByIdTtlMs);

      result.set(twitchId, payload);
    }

    return result;
  }

  // ========== 直播狀態 ==========

  /**
   * 批量獲取直播狀態詳細資訊（嚴格版）：失敗時 throw。
   * 會據此寫入狀態或結束 session 的呼叫端必須用這個版本，詳見
   * twurpleHelixService.getStreamsByUserIdsStrict 的註解。
   */
  async getStreamsByUserIdsStrict(userIds: string[]) {
    return twurpleHelixService.getStreamsByUserIdsStrict(userIds);
  }
}

// 單例模式
export const unifiedTwitchService = new UnifiedTwitchService();
