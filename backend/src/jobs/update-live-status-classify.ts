import { webSocketGateway } from "../services/websocket.gateway";
import {
  BASE_API_BATCH_SIZE,
  LAST_CHECK_UPDATE_INTERVAL_MS,
  MAX_SLOW_POLL_GROUPS,
  MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE,
  SLOW_POLL_GROUPS,
  TARGET_SLOW_CHANNELS_PER_CYCLE,
} from "./update-live-status-config";
import {
  isHelixTransitionWithinGrace,
  recordObservedLive,
  shouldEmitChannelUpdate,
} from "./update-live-status-transitions";
import type {
  ChangedChannelUpdate,
  HelixStreamSnapshot,
  LiveChannelUpdate,
  MonitoredChannelRow,
} from "./update-live-status.types";

/**
 * channels_list（追蹤頻道列表）是否需要失效。
 * 只有開播/下播、標題、遊戲、開播時間（換場）變動才算；單純 viewerCount
 * 變動不算——活躍頻道幾乎每分鐘都在變，以前因此每輪都把全部 viewer 的
 * channels_list 清光。列表上的觀眾數靠快取 TTL（CacheTTL.MEDIUM 3 分鐘，
 * adaptive 下更短）更新，即時數字另有 WebSocket channel.update 推播。
 */
export function affectsFollowedChannelsList(
  channel: Pick<
    MonitoredChannelRow,
    "isLive" | "currentTitle" | "currentGameName" | "currentStreamStartedAt"
  >,
  stream: { title: string; gameName: string; startedAt?: Date | null } | undefined
): boolean {
  const isLive = !!stream;
  if (channel.isLive !== isLive) {
    return true;
  }
  if (!stream) {
    return false;
  }
  return (
    // 標題不在列表回傳，不清快取
    channel.currentGameName !== stream.gameName ||
    channel.currentStreamStartedAt?.getTime() !== (stream.startedAt ?? null)?.getTime()
  );
}

export function hasStreamMetadataChanged(
  channel: Pick<
    MonitoredChannelRow,
    "currentViewerCount" | "currentTitle" | "currentGameName" | "currentStreamStartedAt"
  >,
  stream: {
    viewerCount: number;
    title: string;
    gameName: string;
    startedAt?: Date | null;
  }
): boolean {
  return (
    channel.currentViewerCount !== stream.viewerCount ||
    channel.currentTitle !== stream.title ||
    channel.currentGameName !== stream.gameName ||
    channel.currentStreamStartedAt?.getTime() !== (stream.startedAt ?? null)?.getTime()
  );
}

export function getPollGroup(channelId: string, groups: number): number {
  let sum = 0;
  for (let i = 0; i < channelId.length; i++) {
    sum += channelId.charCodeAt(i);
  }
  return Math.abs(sum) % groups;
}

export function getAdaptiveSlowPollGroups(slowChannelCount: number): number {
  const dynamicGroups = Math.ceil(slowChannelCount / TARGET_SLOW_CHANNELS_PER_CYCLE);
  return Math.max(
    SLOW_POLL_GROUPS,
    Math.min(MAX_SLOW_POLL_GROUPS, dynamicGroups || SLOW_POLL_GROUPS)
  );
}

export function getApiBatchSize(scannedCount: number): number {
  return scannedCount > 2000 ? 60 : scannedCount > 1000 ? 80 : BASE_API_BATCH_SIZE;
}

function selectChannelsForCheckUpdate<T extends { id: string; twitchChannelId: string }>(
  channels: T[],
  groups: number,
  currentIndex: number,
  maxItems: number = MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE
): T[] {
  const filtered = channels.filter(
    (channel) => getPollGroup(channel.twitchChannelId, groups) === currentIndex
  );

  if (filtered.length <= maxItems) {
    return filtered;
  }

  return filtered.slice(0, maxItems);
}

/**
 * 本批要寫 lastLiveCheckAt 的候選（WP 純函式）：首查頻道一律寫入
 * （不受輪詢群組與預算限制，否則離線首查頻道停在 NULL、每輪強制查詢）；
 * 其餘受慢速輪詢群組與本輪預算限制。只回傳用掉的預算，由呼叫端扣減，
 * 且必須在寫 DB 前扣（寫入失敗不退預算）。
 */
export function selectCheckUpdateCandidates(
  batch: MonitoredChannelRow[],
  now: Date,
  groups: number,
  currentIndex: number,
  budget: number
): { candidates: MonitoredChannelRow[]; budgetUsed: number } {
  const firstCheckChannels = batch.filter((c) => !c.lastLiveCheckAt);
  const channelsNeedingCheckUpdate = batch.filter(
    (c) =>
      c.lastLiveCheckAt &&
      now.getTime() - c.lastLiveCheckAt.getTime() > LAST_CHECK_UPDATE_INTERVAL_MS
  );
  const selectedCheckUpdates = selectChannelsForCheckUpdate(
    channelsNeedingCheckUpdate,
    groups,
    currentIndex,
    Math.max(0, budget)
  );
  return {
    candidates: [...firstCheckChannels, ...selectedCheckUpdates],
    budgetUsed: selectedCheckUpdates.length,
  };
}

/**
 * 分類本批頻道（WP）：同步執行，channel.update 在 DB 寫入前推播
 * （寫入失敗也照推，與拆分前一致）；寬限期跳過的頻道只計數，
 * 不推播、不設 dirty。計數與 dirty 由呼叫端在下一個 await 前提交。
 * fetchedAtMs 是送出 Helix 請求前的時刻（XP 在線觀察時間戳用它，
 * 不用回應後時間：請求期間程序凍結時，舊資料不可標成新觀察）。
 */
export function classifyBatchChannels(
  batch: MonitoredChannelRow[],
  streamMap: Map<string, HelixStreamSnapshot>,
  fetchedAtMs: number
): {
  changedUpdates: ChangedChannelUpdate[];
  liveUpdates: LiveChannelUpdate[];
  changedTwitchIds: Set<string>;
  liveCount: number;
  offlineCount: number;
  followedChannelsListDirty: boolean;
} {
  const changedUpdates: ChangedChannelUpdate[] = [];
  const liveUpdates: LiveChannelUpdate[] = [];
  const changedTwitchIds = new Set<string>();
  let liveCount = 0;
  let offlineCount = 0;
  let followedChannelsListDirty = false;

  for (const channel of batch) {
    const stream = streamMap.get(channel.twitchChannelId);
    const isLive = !!stream;
    const wasLive = channel.isLive;
    // Helix 延遲寬限，跳過本輪的狀態轉換（不寫 DB、不推播），下一輪再判斷
    if (isHelixTransitionWithinGrace(channel, stream, Date.now())) {
      if (wasLive) {
        liveCount++;
      } else {
        offlineCount++;
      }
      continue;
    }
    if (!followedChannelsListDirty && affectsFollowedChannelsList(channel, stream)) {
      followedChannelsListDirty = true;
    }

    if (isLive) {
      // XM/XP：看到在線就記觀察時刻，放在 metadataChanged 判斷外
      // （資料全沒變的頻道正是最需要此記錄者）、DB 寫入前（寫入
      // 失敗也算已證實在線，之後下播是真的）；不以 stream.startedAt
      // 過濾——DB 仍是舊場、Helix 已是新場且寫入失敗時，新場下播
      // 不可被舊場的 previousStartedAt 誤殺。寬限跳過者上方已
      // continue，不會記（那可能是 EventSub 下播後的 Helix 舊資料）。
      recordObservedLive(channel.id, fetchedAtMs);
      liveCount++;
      const viewerCount = stream.viewerCount;
      const title = stream.title;
      const gameName = stream.gameName;
      const startedAt = stream.startedAt ?? null;
      const nowMs = Date.now();
      const metadataChanged = hasStreamMetadataChanged(channel, stream);

      if ((!wasLive || metadataChanged) && shouldEmitChannelUpdate(channel.id, !wasLive, nowMs)) {
        webSocketGateway.broadcastStreamStatus("channel.update", {
          channelId: channel.id,
          channelName: channel.channelName,
          twitchChannelId: channel.twitchChannelId,
          title,
          gameName,
          viewerCount,
          startedAt,
        });
      }

      if (metadataChanged) {
        liveUpdates.push({
          channelId: channel.id,
          twitchId: channel.twitchChannelId,
          viewerCount,
          title,
          gameName,
          startedAt,
        });
      }
    } else {
      offlineCount++;
    }

    if (wasLive !== isLive) {
      changedUpdates.push({
        channelId: channel.id,
        channelName: channel.channelName,
        twitchId: channel.twitchChannelId,
        wasLive,
        isLive,
        firstCheck: !channel.lastLiveCheckAt,
        previousStartedAt: channel.currentStreamStartedAt,
        viewerCount: isLive ? stream.viewerCount : 0,
        title: isLive ? stream.title : "",
        gameName: isLive ? stream.gameName : "",
        startedAt: isLive ? stream.startedAt : null,
      });
      changedTwitchIds.add(channel.twitchChannelId);
    }
  }

  return {
    changedUpdates,
    liveUpdates,
    changedTwitchIds,
    liveCount,
    offlineCount,
    followedChannelsListDirty,
  };
}

/**
 * 本批有開台/下播轉換時，推播前先清追蹤列表快取。原本整輪結束才清
 * 一次，第一批推播與清除之間隔好幾秒，前端收到推播重拉列表會拿到
 * 舊快取、狀態來回跳。整輪尾的清除保留給純標題/遊戲變動。
 * 回傳 true 表示已清除（呼叫端才清 dirty）；無轉換或清除失敗回 false，
 * 保留 dirty 讓整輪尾再試一次。失效失敗仍照常推播。
 */
