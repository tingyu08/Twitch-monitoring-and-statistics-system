import { invalidateLiveChannelsSnapshot } from "../services/viewer-live-snapshot.service";
import { webSocketGateway } from "../services/websocket.gateway";
import {
  CACHE_INVALIDATION_CONCURRENCY,
  mapBoundedParallelSettled,
} from "../utils/bounded-parallel";
import { cacheManager } from "../utils/cache-manager";
import { logger } from "../utils/logger";
import {
  STREAM_OFFLINE_DEBOUNCE_MS,
  STREAM_ONLINE_DEBOUNCE_MS,
  markStreamOnlineTransition,
  shouldEmitStreamOffline,
} from "../utils/stream-transition-tracker";
import {
  STREAM_ONLINE_STALE_MS,
  isStreamStartedBeforeModuleLoad,
  shouldEmitStreamOnline,
  shouldSuppressStaleOffline,
  shouldSuppressStaleOnline,
} from "./update-live-status-transitions";
import type { ChangedChannelUpdate, LiveStatusRunState } from "./update-live-status.types";

export async function invalidateCachesForBatchTransitions(
  changedUpdates: ChangedChannelUpdate[],
  succeededTwitchIds: Set<string>
): Promise<boolean> {
  const transitions = changedUpdates.filter(
    (update) => succeededTwitchIds.has(update.twitchId) && update.wasLive !== update.isLive
  );
  if (transitions.length === 0) {
    return false;
  }
  try {
    // AEK（rescore-2 #12）：只清全站直播快照，不再清所有觀眾清單；
    // 轉換頻道的詳細頁 BFF 快取（channel: tag）有限並行一併清，
    // 任一失敗回 false 保留 dirty 讓整輪尾再試。
    await invalidateLiveChannelsSnapshot();
    const channelInvalidations = await mapBoundedParallelSettled(
      transitions,
      CACHE_INVALIDATION_CONCURRENCY,
      (update) => cacheManager.invalidateTag(`channel:${update.channelId}`)
    );
    const failure = channelInvalidations.find(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (failure) {
      throw failure.reason;
    }
    return true;
  } catch (error) {
    logger.warn("Jobs", "失效追蹤頻道列表快取失敗", error);
    return false;
  }
}

/**
 * 整輪尾／外層 catch 共用的追蹤列表快取清除（XE）：dirty 才清，
 * await 前先清旗標，一個 dirty 至多嘗試一次（尾清後若記錄拋錯進
 * catch 不會再清）；失敗只 warn 不拋，不掩蓋原錯誤。與批次轉換清除
 * 不同，那邊失敗須保留 dirty 讓整輪尾再試，故不共用。
 */
export async function invalidateFollowedChannelsListIfDirty(
  state: LiveStatusRunState
): Promise<void> {
  if (!state.followedChannelsListDirty) {
    return;
  }
  state.followedChannelsListDirty = false;
  try {
    await invalidateLiveChannelsSnapshot();
  } catch (error) {
    logger.warn("Jobs", "失效追蹤頻道列表快取失敗", error);
  }
}

/**
 * 推播開/關台（WP）：只有 DB 寫入成功的頻道才推；防抖結果在此刻
 * 才算（不可在分類階段預先算好）。同步執行，自己讀 Date.now()。
 */
export function broadcastLiveTransitions(
  changedUpdates: ChangedChannelUpdate[],
  succeededTwitchIds: Set<string>
): { onlineChanges: number; offlineChanges: number } {
  let onlineChanges = 0;
  let offlineChanges = 0;
  if (changedUpdates.length === 0) {
    return { onlineChanges, offlineChanges };
  }
  const nowMs = Date.now();
  for (const update of changedUpdates) {
    if (!succeededTwitchIds.has(update.twitchId)) {
      continue;
    }
    if (!update.wasLive && update.isLive) {
      // /EI/EJ：開台已寫入 DB，下一次關台是新的狀態轉換，
      // 重置 offline 防抖與 EventSub 下播記錄（與 EventSub 共用 helper）
      markStreamOnlineTransition(update.channelId);
      // 首次發現（lastLiveCheckAt IS NULL）不是開台事件，
      // 只寫 DB；前端已收到上面的 channel.update，不推 stream.online 假 toast。
      if (update.firstCheck) {
        continue;
      }
      // 防抖只擋 toast，不擋狀態；被擋下時仍推 stream.online
      // 但帶 notify:false，前端照常套用開台狀態、不跳通知（與 EventSub 一致）。
      const notify = shouldEmitStreamOnline(update.channelId, nowMs, update.startedAt);
      webSocketGateway.broadcastStreamStatus("stream.online", {
        channelId: update.channelId,
        channelName: update.channelName,
        twitchChannelId: update.twitchId,
        title: update.title,
        gameName: update.gameName,
        viewerCount: update.viewerCount,
        startedAt: update.startedAt,
        notify,
      });
      if (notify) {
        onlineChanges++;
      } else {
        logger.debug(
          "Jobs",
          isStreamStartedBeforeModuleLoad(update.startedAt)
            ? `stream.online 重啟前已開台（只推狀態不通知）: ${update.channelName}`
            : shouldSuppressStaleOnline(update.startedAt, nowMs)
              ? `stream.online 開台已逾 ${STREAM_ONLINE_STALE_MS / 60000} 分鐘（只推狀態不通知）: ${update.channelName}`
              : `stream.online 防抖（只推狀態不通知）: ${update.channelName} (距上次通知未滿 ${STREAM_ONLINE_DEBOUNCE_MS / 1000}s)`
        );
      }
    } else if (update.wasLive && !update.isLive) {
      // 首查（新追蹤或重新啟用）的 isLive=true 是殘留快取，
      // 不是真的下播事件；只寫 DB，不推下播 toast。
      if (update.firstCheck) {
        continue;
      }
      // XM/XP：重啟前場次首掃或觀察間隔過久的下播只更新狀態不
      // 通知，且不呼叫防抖——防抖記錄語意是「已推播」，seed 會讓
      // shared/eventsub 模式下稍後到的 EventSub 真下播被誤擋。
      // 不 broadcast 比照防抖/firstCheck（前端 stream.offline 不看
      // notify，送 notify:false 仍會 toast）。
      if (shouldSuppressStaleOffline(update.channelId, update.previousStartedAt, nowMs)) {
        logger.debug(
          "Jobs",
          `stream.offline 停機/中斷期間下播（只更新狀態不通知）: ${update.channelName}`
        );
        continue;
      }
      if (shouldEmitStreamOffline(update.channelId, nowMs)) {
        webSocketGateway.broadcastStreamStatus("stream.offline", {
          channelId: update.channelId,
          channelName: update.channelName,
          twitchChannelId: update.twitchId,
        });
        offlineChanges++;
      } else {
        logger.debug(
          "Jobs",
          `stream.offline 防抖跳過: ${update.channelName} (距上次通知未滿 ${STREAM_OFFLINE_DEBOUNCE_MS / 1000}s)`
        );
      }
    }
  }
  return { onlineChanges, offlineChanges };
}

/**
 * 處理一批頻道（WP）：try/catch 包住整批（不只 Helix 查詢）——
 * 無變化批次的檢查時間寫入失敗也只算跳過一批，不可衝到整輪層級
 * 中止剩餘分頁或觸發 circuit breaker。helper 一返回就提交計數，
 * 且在下一個 await 之前，拋錯時不丟已扣預算與已計數。
 */
