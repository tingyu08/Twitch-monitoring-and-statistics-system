/**
 * AEG 拆分：stream-status 資料抓取（監控頻道、開播狀態批次查詢、
 * 近期快照、active sessions）。
 */

import { prisma } from "../db/prisma";
import { unifiedTwitchService } from "../services/unified-twitch.service";
import { logger } from "../utils/logger";
import { memoryMonitor } from "../utils/memory-monitor";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import {
  ACTIVE_SESSION_QUERY_CHUNK,
  MAX_CHANNELS_PER_BATCH,
  RECENT_CHANNEL_STATUS_MAX_AGE_MS,
} from "./stream-status-config";
import type {
  ActiveStreamSession,
  LiveStreamInfo,
  MonitoredChannel,
  StreamStatusResult,
  StreamStatusRunStats,
} from "./stream-status.types";

export async function collectLiveStreams(
  channels: MonitoredChannel[],
  result: StreamStatusResult,
  runStats: StreamStatusRunStats,
  isTimedOut: () => boolean
): Promise<{
  liveStreamMap: Map<string, LiveStreamInfo>;
  failedChannelIdSet: Set<string>;
  truncated: boolean;
}> {
  const now = new Date();
  const staleTwitchChannelIds: string[] = [];
  const liveStreamMap = new Map<string, LiveStreamInfo>();

  for (const channel of channels) {
    if (hasFreshChannelStatus(channel, now)) {
      const freshStream = getFreshStreamFromChannel(channel);
      if (freshStream) {
        liveStreamMap.set(freshStream.userId, freshStream);
      }
      continue;
    }
    staleTwitchChannelIds.push(channel.twitchChannelId);
  }

  const {
    streams: liveStreams,
    failedChannelIds,
    truncated,
    lastError: fetchError,
  } = await fetchStreamStatuses(staleTwitchChannelIds, isTimedOut);
  if (fetchError !== undefined) {
    runStats.lastError = fetchError;
  }
  for (const stream of liveStreams) {
    liveStreamMap.set(stream.userId, stream);
  }

  // 查詢失敗的頻道本輪完全跳過：不計 online/offline、不結束 session、
  // 不停聊天監聽。注意 endStreamSession 用 new Date 當
  // 結束時間，跳過只會讓直播時長晚一輪（約 5 分鐘）結算，遠好過誤判下播。
  const failedChannelIdSet = new Set(failedChannelIds);
  if (failedChannelIds.length > 0) {
    result.skipped = failedChannelIds.length;
    if (
      staleTwitchChannelIds.length > 0 &&
      failedChannelIds.length === staleTwitchChannelIds.length
    ) {
      result.degraded = true;
      logger.error(
        "JOB",
        `需補抓的 ${staleTwitchChannelIds.length} 個頻道查詢全部失敗，這些頻道狀態保持不變` +
          `（degraded）；另 ${channels.length - staleTwitchChannelIds.length} 個近期快照頻道照常處理`
      );
    } else {
      logger.warn("JOB", `開播狀態查詢失敗，跳過 ${failedChannelIds.length} 個頻道`);
    }
  }

  logger.debug(
    "JOB",
    `正在監控 ${channels.length} 個頻道，使用 ${channels.length - staleTwitchChannelIds.length} 個近期快照，補抓 ${staleTwitchChannelIds.length} 個頻道，發現 ${liveStreamMap.size} 個直播中`
  );

  return { liveStreamMap, failedChannelIdSet, truncated };
}

/**
 * 獲取所有需要監控的頻道
 */
export async function getActiveChannels(): Promise<MonitoredChannel[]> {
  // YL：唯讀查詢加逾時（見 JOB_STUCK_MS 註解）
  const channels = await withTimeout(
    prisma.channel.findMany({
      where: { isMonitored: true },
      select: {
        id: true,
        streamerId: true,
        twitchChannelId: true,
        channelName: true,
        isLive: true,
        lastLiveCheckAt: true,
        currentViewerCount: true,
        currentTitle: true,
        currentGameName: true,
        currentStreamStartedAt: true,
      },
    }),
    API_TIMEOUT_MS.LONG,
    "getActiveChannels timed out"
  );

  if (process.env.NODE_ENV !== "production") {
    logger.debug("JOB", `頻道統計：目前監控中 ${channels.length} 個頻道`);
  }

  return channels;
}

/**
 * 批次查詢開播狀態
 *
 * 失敗的批次會原地重試一次（間隔約 1 秒，補網路錯誤與 5xx；Twurple 內部
 * 會處理 429 排隊）；重試仍失敗時，該批頻道會列入 failedChannelIds，
 * 由呼叫端跳過（保持原狀態），絕對不能當成離線處理。
 *
 * YR：批次間與重試前檢查逾時旗標——每批失敗約 31 秒（Helix 15 秒
 * 逾時 + 1 秒 + 重試 15 秒），不檢查時約 8 個失敗批次就超 4 分鐘
 * 逾時、逼近 4.5 分鐘看門狗。逾時後抓到的資料本來就不會被處理，
 * 直接截斷（truncated）由 doExecute 結算；重試前已逾時者該批計
 * failed（第一次查詢確實失敗、保留原錯誤），不計逾時跳過。
 */
async function fetchStreamStatuses(
  twitchChannelIds: string[],
  isTimedOut: () => boolean
): Promise<{
  streams: Array<{
    id: string;
    userId: string;
    userName: string;
    title: string;
    gameName: string;
    viewerCount: number;
    startedAt: Date;
  }>;
  failedChannelIds: string[];
  truncated: boolean;
  lastError: unknown;
}> {
  if (twitchChannelIds.length === 0) {
    return { streams: [], failedChannelIds: [], truncated: false, lastError: undefined };
  }

  const allStreams: Array<{
    id: string;
    userId: string;
    userName: string;
    title: string;
    gameName: string;
    viewerCount: number;
    startedAt: Date;
  }> = [];
  const failedChannelIds: string[] = [];
  let truncated = false;
  let lastError: unknown;

  // 分批查詢 (每批最多 100 個)
  for (let i = 0; i < twitchChannelIds.length; i += MAX_CHANNELS_PER_BATCH) {
    // YR：批次間逾時檢查，剩餘批次不再抓（見上方說明）
    if (isTimedOut()) {
      truncated = true;
      break;
    }
    const batch = twitchChannelIds.slice(i, i + MAX_CHANNELS_PER_BATCH);

    try {
      const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
      allStreams.push(...streams);
    } catch (error) {
      logger.warn("JOB", `批次查詢失敗（${i}-${i + batch.length}），1 秒後重試一次`, error);
      let retryAbandoned = false;
      try {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        // YR：等待期間已逾時就放棄重試，該批計 failed（見上方說明）
        if (isTimedOut()) {
          retryAbandoned = true;
          throw error;
        }
        const streams = await unifiedTwitchService.getStreamsByUserIdsStrict(batch);
        allStreams.push(...streams);
      } catch (retryError) {
        lastError = retryError;
        logger.error(
          "JOB",
          retryAbandoned
            ? `批次查詢失敗且已逾時，放棄重試，跳過 ${batch.length} 個頻道`
            : `批次查詢重試失敗，跳過 ${batch.length} 個頻道`,
          retryError
        );
        failedChannelIds.push(...batch);
      }
    }

    // 記憶體/CPU 優化：僅在記憶體壓力高時短暫休息
    if (i + MAX_CHANNELS_PER_BATCH < twitchChannelIds.length && memoryMonitor.isNearLimit()) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  return { streams: allStreams, failedChannelIds, truncated, lastError };
}

function hasFreshChannelStatus(channel: MonitoredChannel, now: Date): boolean {
  if (!channel.lastLiveCheckAt) {
    return false;
  }

  const ageMs = now.getTime() - channel.lastLiveCheckAt.getTime();
  if (ageMs < 0 || ageMs > RECENT_CHANNEL_STATUS_MAX_AGE_MS) {
    return false;
  }

  if (!channel.isLive) {
    return true;
  }

  // EventSub 開台先清 viewerCount/title/game 為 null，取得 Helix 真實快照前不算新鮮，避免假 0 樣本
  return Boolean(channel.currentStreamStartedAt) && channel.currentViewerCount !== null;
}

function getFreshStreamFromChannel(channel: MonitoredChannel): {
  id: string;
  userId: string;
  userName: string;
  title: string;
  gameName: string;
  viewerCount: number;
  startedAt: Date;
} | null {
  if (!channel.isLive || !channel.currentStreamStartedAt) {
    return null;
  }

  return {
    id: `channel:${channel.id}:${channel.currentStreamStartedAt.toISOString()}`,
    userId: channel.twitchChannelId,
    userName: channel.channelName,
    title: channel.currentTitle || channel.channelName,
    // 沒設分類時 Helix 回空字串，如實保留；不可冒充 Just Chatting 寫入場次
    gameName: channel.currentGameName ?? "",
    viewerCount: channel.currentViewerCount ?? 0,
    startedAt: channel.currentStreamStartedAt,
  };
}

/**
 * 分批查詢 active sessions（降低 DB 壓力）
 */
export async function fetchActiveSessions(channelIds: string[]): Promise<ActiveStreamSession[]> {
  if (channelIds.length === 0) {
    return [];
  }

  const sessions: ActiveStreamSession[] = [];
  for (let i = 0; i < channelIds.length; i += ACTIVE_SESSION_QUERY_CHUNK) {
    const chunk = channelIds.slice(i, i + ACTIVE_SESSION_QUERY_CHUNK);
    const activeSessions = await withTimeout(
      prisma.streamSession.findMany({
        where: {
          endedAt: null,
          channelId: { in: chunk },
        },
        select: {
          id: true,
          channelId: true,
          twitchStreamId: true,
          startedAt: true,
          avgViewers: true,
          peakViewers: true,
          title: true,
          category: true,
        },
      }),
      API_TIMEOUT_MS.LONG,
      "fetchActiveSessions timed out"
    );
    sessions.push(...activeSessions);
  }

  return sessions;
}
