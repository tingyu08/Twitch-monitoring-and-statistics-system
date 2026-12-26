import { webSocketGateway } from "./websocket.gateway";
import { cacheManager } from "../utils/cache-manager";
import { logger } from "../utils/logger";
import {
  CACHE_INVALIDATION_CONCURRENCY,
  mapBoundedParallelSettled,
} from "../utils/bounded-parallel";
import type { FlushBatchResult } from "./viewer-message.types";

/**
 * flush commit 後的推播與快取失效自
 * viewer-message-persistence（repository 層）抽出。repository 只負責
 * 落地與 watch-time 待辦，推播經建構注入的 handler 執行（預設即本函式，
 * singleton 與既有測試行為不變）。
 */
export async function notifyViewerStatsAfterFlush(result: FlushBatchResult): Promise<void> {
  const viewerDeltaMap = new Map<string, Map<string, number>>();
  const affectedViewerIds = new Set<string>();

  for (const daily of result.dailyStatIncrements.values()) {
    if (daily.messageCount <= 0) {
      continue;
    }

    affectedViewerIds.add(daily.viewerId);
    const perViewer = viewerDeltaMap.get(daily.viewerId) || new Map<string, number>();
    perViewer.set(daily.channelId, (perViewer.get(daily.channelId) || 0) + daily.messageCount);
    viewerDeltaMap.set(daily.viewerId, perViewer);
  }

  for (const [viewerId, perChannel] of viewerDeltaMap.entries()) {
    const updates = Array.from(perChannel.entries()).map(([channelId, messageCountDelta]) => ({
      channelId,
      messageCountDelta,
    }));

    const onlyUpdate = updates.length === 1 ? updates[0] : undefined;
    if (onlyUpdate) {
      webSocketGateway.emitViewerStats(viewerId, onlyUpdate);
    } else {
      webSocketGateway.emitViewerStatsBatch(viewerId, updates);
    }
  }

  // 有限並行 allSettled 全部嘗試，失敗只計數
  // log 不往外拋（資料已 commit，維持不重排語意）。
  const invalidations = await mapBoundedParallelSettled(
    Array.from(affectedViewerIds),
    CACHE_INVALIDATION_CONCURRENCY,
    (viewerId) => cacheManager.invalidateTag(`viewer:${viewerId}`)
  );
  const failures = invalidations.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected"
  );
  if (failures.length > 0) {
    logger.warn(
      "ViewerMessage",
      `批次寫入後快取失效失敗 ${failures.length}/${invalidations.length} 位觀眾（資料已落地，靠 TTL 兜底）`,
      failures[0]?.reason
    );
  }
}
