import type { FollowedChannel } from "@/lib/api/viewer";

// 參數放寬為 Pick，ChannelProfileHeader 的
// channel（非 FollowedChannel）也能共用同一 fallback；format=png
// 不可省，ui-avatars 無 format/size 時可能回 image/svg+xml，
// Next optimizer 預設拒 SVG（後端同款帶 size=150 實測回 png）。
export function buildAvatarUrl(
  channel: Pick<FollowedChannel, "avatarUrl" | "displayName">
): string {
  return (
    channel.avatarUrl ||
    `https://ui-avatars.com/api/?name=${encodeURIComponent(channel.displayName)}&background=6366f1&color=fff&format=png`
  );
}

export function formatStreamDuration(startedAt: string): string {
  const start = new Date(startedAt);
  // socket startedAt 經守衛仍可能是壞字串，原印 NaNm；旁邊有
  // 「開台時間」標籤，fallback 用 "-" 不用空白。
  if (Number.isNaN(start.getTime())) {
    return "-";
  }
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

  filtered.sort(compareFollowedChannels);

  return filtered;
}

// 排序 comparator 抽出（原 inline 複雜度 24 超標），
// 平手次序與原版逐項相同：開台優先、訊息數、開台/最後觀看時間、
// 追蹤時間、顯示名稱、id。
function compareFollowedChannels(a: FollowedChannel, b: FollowedChannel): number {
  if (a.isLive && !b.isLive) return -1;
  if (!a.isLive && b.isLive) return 1;

  const messageDiff = (b.messageCount || 0) - (a.messageCount || 0);
  if (messageDiff !== 0) return messageDiff;

  return a.isLive && b.isLive ? compareLivePair(a, b) : compareOfflinePair(a, b);
}

function compareLivePair(a: FollowedChannel, b: FollowedChannel): number {
  const startedDiff = timeValue(b.streamStartedAt) - timeValue(a.streamStartedAt);
  if (startedDiff !== 0) return startedDiff;

  return compareFollowedThenName(a, b);
}

function compareOfflinePair(a: FollowedChannel, b: FollowedChannel): number {
  const lastWatchedDiff = timeValue(b.lastWatched) - timeValue(a.lastWatched);
  if (lastWatchedDiff !== 0) return lastWatchedDiff;

  return compareFollowedThenName(a, b);
}

function compareFollowedThenName(a: FollowedChannel, b: FollowedChannel): number {
  const followedDiff = timeValue(b.followedAt) - timeValue(a.followedAt);
  if (followedDiff !== 0) return followedDiff;

  const displayDiff = a.displayName.localeCompare(b.displayName, "zh-Hant");
  if (displayDiff !== 0) return displayDiff;

  return a.id.localeCompare(b.id);
}

function timeValue(value: string | null | undefined): number {
  // 壞字串原回 NaN，NaN !== 0 使比較器直接回 NaN、跳過後續
  // 平手規則並可能打亂正常頻道順序；壞值視同無時間回 0。
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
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

// 與後端 websocket.gateway MAX_CHANNEL_ROOMS_PER_SOCKET 一致。
export const MAX_SOCKET_CHANNEL_ROOMS = 50;

/**
 * 決定 dashboard 要加入哪些 socket channel 房間。
 * 只取當頁頻道 + 目前開台頻道（當頁優先），合計不超過 max；
 * 不再對全部追蹤頻道（可達 2000）逐一 join。
 * 若仍未滿 max，再依序以其餘追蹤頻道補滿，
 * 讓追蹤 ≤ 50 的使用者維持全覆蓋（其他頁頻道開台仍會收到 stream.online）。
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
  // 當頁 + 開台後仍有餘額，依序補入其餘追蹤頻道。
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
    startedAt?: string | null;
    title?: string;
    gameName?: string;
  }
) {
  const next = resolveStreamOnlineFields(ch, data);

  if (isSameStreamOnlineState(ch, next)) {
    return ch;
  }

  return {
    ...ch,
    category: next.category,
    categoryAt:
      next.category !== ch.category ? Date.now() : next.sameStream ? ch.categoryAt : undefined,
    isLive: true,
    viewerCount: next.viewerCount,
    streamStartedAt: next.startedAt,
    currentTitle: next.currentTitle,
    currentGameName: next.currentGameName,
    currentViewerCount: next.currentViewerCount,
    currentStreamStartedAt: next.startedAt,
    viewerCountAt:
      data.viewerCount !== undefined ? Date.now() : next.sameStream ? ch.viewerCountAt : undefined,
    liveStatusAt: Date.now(),
  };
}

// 欄位解析與未變判斷抽出（原函式複雜度 22 超標），
// 取值與短路順序與原版相同。
function resolveStreamOnlineFields(
  ch: FollowedChannel,
  data: {
    viewerCount?: number;
    startedAt?: string | null;
    title?: string;
    gameName?: string;
  }
) {
  // 推播沒帶觀眾數且非同場直播時設 null（尚未取得快照），不沿用舊值
  const sameStream =
    ch.isLive &&
    (!data.startedAt ||
      data.startedAt === ch.currentStreamStartedAt ||
      data.startedAt === ch.streamStartedAt);

  return {
    sameStream,
    viewerCount: data.viewerCount ?? (sameStream ? ch.viewerCount : null),
    currentViewerCount: data.viewerCount ?? (sameStream ? ch.currentViewerCount : undefined),
    currentTitle: data.title || ch.currentTitle,
    currentGameName: data.gameName || ch.currentGameName,
    // 卡片讀的是 category，推播帶遊戲名時要一起更新，否則等下次輪詢才換；
    // 沒帶時沿用清單值，不可用 currentGameName（可能是更早的推播值）
    category: data.gameName || ch.category,
    startedAt:
      data.startedAt || ch.currentStreamStartedAt || ch.streamStartedAt || new Date().toISOString(),
  };
}

function isSameStreamOnlineState(
  ch: FollowedChannel,
  next: ReturnType<typeof resolveStreamOnlineFields>
): boolean {
  return (
    ch.isLive &&
    ch.viewerCount === next.viewerCount &&
    ch.currentViewerCount === next.currentViewerCount &&
    ch.currentTitle === next.currentTitle &&
    ch.currentGameName === next.currentGameName &&
    ch.category === next.category &&
    ch.currentStreamStartedAt === next.startedAt &&
    ch.streamStartedAt === next.startedAt
  );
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
    liveStatusAt: Date.now(),
  };
}

export function applyChannelUpdate(
  ch: FollowedChannel,
  data: {
    viewerCount?: number;
    title?: string;
    gameName?: string;
    startedAt?: string | null;
  }
) {
  const nextViewerCount = data.viewerCount ?? ch.viewerCount;
  const nextCurrentViewerCount = data.viewerCount ?? ch.currentViewerCount;
  const nextTitle = data.title || ch.currentTitle;
  const nextGame = data.gameName || ch.currentGameName;
  // 卡片讀的是 category，換分類推播要一起更新（同 resolveStreamOnlineFields）
  const nextCategory = data.gameName || ch.category;
  const nextStartedAt = data.startedAt || ch.currentStreamStartedAt;

  if (
    ch.viewerCount === nextViewerCount &&
    ch.currentViewerCount === nextCurrentViewerCount &&
    ch.currentTitle === nextTitle &&
    ch.currentGameName === nextGame &&
    ch.category === nextCategory &&
    ch.currentStreamStartedAt === nextStartedAt
  ) {
    return ch;
  }

  return {
    ...ch,
    category: nextCategory,
    categoryAt: nextCategory !== ch.category ? Date.now() : ch.categoryAt,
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
    messageCountAt: Date.now(), // 合併輪詢時判斷增量是否晚於請求開始
  };
}
