import type { FollowedChannel } from "@/lib/api/viewer";

export function buildAvatarUrl(channel: FollowedChannel): string {
  return (
    channel.avatarUrl ||
    `https://ui-avatars.com/api/?name=${encodeURIComponent(channel.displayName)}&background=6366f1&color=fff`
  );
}

export function formatStreamDuration(startedAt: string): string {
  const start = new Date(startedAt);
  const now = new Date();
  const diffMs = now.getTime() - start.getTime();

  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

export function filterAndSortChannels(
  channels: FollowedChannel[] | null | undefined,
  searchQuery: string
) {
  /* istanbul ignore next */
  const sourceChannels = Array.isArray(channels) ? channels : [];
  const lowerQuery = searchQuery.trim().toLowerCase();
  const filtered =
    lowerQuery.length > 0
      ? sourceChannels.filter(
          (ch) =>
            ch.channelName.toLowerCase().includes(lowerQuery) ||
            ch.displayName.toLowerCase().includes(lowerQuery)
        )
      : [...sourceChannels];

  filtered.sort((a, b) => {
    if (a.isLive && !b.isLive) return -1;
    if (!a.isLive && b.isLive) return 1;

    const messageDiff = (b.messageCount || 0) - (a.messageCount || 0);
    if (messageDiff !== 0) return messageDiff;

    if (a.isLive && b.isLive) {
      const aStarted = a.streamStartedAt ? new Date(a.streamStartedAt).getTime() : 0;
      const bStarted = b.streamStartedAt ? new Date(b.streamStartedAt).getTime() : 0;
      if (aStarted !== bStarted) return bStarted - aStarted;

      const aFollowed = a.followedAt ? new Date(a.followedAt).getTime() : 0;
      const bFollowed = b.followedAt ? new Date(b.followedAt).getTime() : 0;
      if (aFollowed !== bFollowed) return bFollowed - aFollowed;

      const displayDiff = a.displayName.localeCompare(b.displayName, "zh-Hant");
      if (displayDiff !== 0) return displayDiff;

      return a.id.localeCompare(b.id);
    }

    const aLast = a.lastWatched ? new Date(a.lastWatched).getTime() : 0;
    const bLast = b.lastWatched ? new Date(b.lastWatched).getTime() : 0;
    if (aLast !== bLast) return bLast - aLast;

    const aFollowed = a.followedAt ? new Date(a.followedAt).getTime() : 0;
    const bFollowed = b.followedAt ? new Date(b.followedAt).getTime() : 0;
    if (aFollowed !== bFollowed) return bFollowed - aFollowed;

    const displayDiff = a.displayName.localeCompare(b.displayName, "zh-Hant");
    if (displayDiff !== 0) return displayDiff;

    return a.id.localeCompare(b.id);
  });

  return filtered;
}

export function getCurrentPageChannels(
  channels: FollowedChannel[],
  currentPage: number,
  perPage: number
) {
  const startIndex = (currentPage - 1) * perPage;
  const endIndex = startIndex + perPage;
  return channels.slice(startIndex, endIndex);
}

// 第 6 輪審查 CQ：與後端 websocket.gateway MAX_CHANNEL_ROOMS_PER_SOCKET 一致。
export const MAX_SOCKET_CHANNEL_ROOMS = 50;

/**
 * 第 6 輪審查 CQ：決定 dashboard 要加入哪些 socket channel 房間。
 * 只取當頁頻道 + 目前開台頻道（當頁優先），合計不超過 max；
 * 不再對全部追蹤頻道（可達 2000）逐一 join。
 * 第 6 輪審查 CV：若仍未滿 max，再依序以其餘追蹤頻道補滿，
 * 讓追蹤 ≤ 50 的使用者維持 CQ 前的全覆蓋（其他頁頻道開台仍會收到 stream.online）。
 */
export function selectSocketRoomChannelIds(
  pageChannels: FollowedChannel[],
  allChannels: FollowedChannel[],
  max: number = MAX_SOCKET_CHANNEL_ROOMS
): string[] {
  const ids = new Set<string>();
  for (const ch of pageChannels) {
    if (ids.size >= max) break;
    ids.add(ch.id);
  }
  for (const ch of allChannels) {
    if (ids.size >= max) break;
    if (ch.isLive) ids.add(ch.id);
  }
  // 第 6 輪審查 CV：當頁 + 開台後仍有餘額，依序補入其餘追蹤頻道。
  for (const ch of allChannels) {
    if (ids.size >= max) break;
    ids.add(ch.id);
  }
  return [...ids];
}

export function buildListenChannelsPayload(channels: FollowedChannel[]) {
  return channels
    .filter((ch) => ch.isLive)
    .map((ch) => ({ channelName: ch.channelName, isLive: true }));
}

export function applyStreamOnlineUpdate(
  ch: FollowedChannel,
  data: {
    viewerCount?: number;
    startedAt?: string;
    title?: string;
    gameName?: string;
  }
) {
  // TV：推播沒帶觀眾數且非同場直播時設 null（尚未取得快照），不沿用舊值
  const sameStream =
    ch.isLive &&
    (!data.startedAt ||
      data.startedAt === ch.currentStreamStartedAt ||
      data.startedAt === ch.streamStartedAt);
  const nextViewerCount = data.viewerCount ?? (sameStream ? ch.viewerCount : null);
  const nextCurrentViewerCount =
    data.viewerCount ?? (sameStream ? ch.currentViewerCount : undefined);
  const nextTitle = data.title || ch.currentTitle;
  const nextGame = data.gameName || ch.currentGameName;
  const nextStartedAt =
    data.startedAt || ch.currentStreamStartedAt || ch.streamStartedAt || new Date().toISOString();

  if (
    ch.isLive &&
    ch.viewerCount === nextViewerCount &&
    ch.currentViewerCount === nextCurrentViewerCount &&
    ch.currentTitle === nextTitle &&
    ch.currentGameName === nextGame &&
    ch.currentStreamStartedAt === nextStartedAt &&
    ch.streamStartedAt === nextStartedAt
  ) {
    return ch;
  }

  return {
    ...ch,
    isLive: true,
    viewerCount: nextViewerCount,
    streamStartedAt: nextStartedAt,
    currentTitle: nextTitle,
    currentGameName: nextGame,
    currentViewerCount: nextCurrentViewerCount,
    currentStreamStartedAt: nextStartedAt,
    viewerCountAt:
      data.viewerCount !== undefined ? Date.now() : sameStream ? ch.viewerCountAt : undefined,
    liveStatusAt: Date.now(), // UP
  };
}

export function applyStreamOfflineUpdate(ch: FollowedChannel) {
  if (
    !ch.isLive &&
    ch.viewerCount === 0 &&
    (ch.currentViewerCount ?? 0) === 0 &&
    !ch.currentStreamStartedAt
  ) {
    return ch;
  }

  return {
    ...ch,
    isLive: false,
    viewerCount: 0,
    streamStartedAt: null,
    currentViewerCount: 0,
    currentStreamStartedAt: undefined,
    viewerCountAt: undefined,
    liveStatusAt: Date.now(), // UP
  };
}

export function applyChannelUpdate(
  ch: FollowedChannel,
  data: { viewerCount?: number; title?: string; gameName?: string; startedAt?: string }
) {
  const nextViewerCount = data.viewerCount ?? ch.viewerCount;
  const nextCurrentViewerCount = data.viewerCount ?? ch.currentViewerCount;
  const nextTitle = data.title || ch.currentTitle;
  const nextGame = data.gameName || ch.currentGameName;
  const nextStartedAt = data.startedAt || ch.currentStreamStartedAt;

  if (
    ch.viewerCount === nextViewerCount &&
    ch.currentViewerCount === nextCurrentViewerCount &&
    ch.currentTitle === nextTitle &&
    ch.currentGameName === nextGame &&
    ch.currentStreamStartedAt === nextStartedAt
  ) {
    return ch;
  }

  return {
    ...ch,
    viewerCount: nextViewerCount,
    currentViewerCount: nextCurrentViewerCount,
    currentTitle: nextTitle,
    currentGameName: nextGame,
    currentStreamStartedAt: nextStartedAt,
    viewerCountAt: data.viewerCount !== undefined ? Date.now() : ch.viewerCountAt,
  };
}

export function applyStatsDelta(ch: FollowedChannel, messageCountDelta: number) {
  return {
    ...ch,
    messageCount: ch.messageCount + messageCountDelta,
    messageCountAt: Date.now(), // VA：合併輪詢時判斷增量是否晚於請求開始
  };
}
