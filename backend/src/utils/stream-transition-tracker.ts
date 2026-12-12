/**
 * 第 6 輪審查 EI：開台/下播推播的共用防抖記錄。
 *
 * 以前 update-live-status（Helix 輪詢）與 EventSub 各自推 stream.online/offline，
 * 彼此不知道對方推過什麼；Helix 延遲時兩邊會互相覆寫 isLive、重複或反向推播。
 * 這裡集中記錄「任一來源最後一次推 stream.online / stream.offline 的時間」，
 * 以及「EventSub 最後一次下播的時間」，讓輪詢 job 能判斷 Helix 資料是否過時。
 */

const MAX_ENTRIES_BEFORE_PRUNE = 10000;
// EventSub 下播記錄只在寬限窗口內有用，超過一小時一律可清
const EVENTSUB_OFFLINE_STALE_MS = 60 * 60 * 1000;

/** 任一來源最後一次推 stream.online 的時間（key: channel.id） */
export const streamOnlineLastEmittedAt = new Map<string, number>();
/** 任一來源最後一次推 stream.offline 的時間（key: channel.id） */
export const streamOfflineLastEmittedAt = new Map<string, number>();
/** EventSub 最後一次下播寫入成功的時間（key: channel.id） */
const eventSubStreamOfflineAt = new Map<string, number>();

function pruneEventSubOffline(nowMs: number): void {
  if (eventSubStreamOfflineAt.size <= MAX_ENTRIES_BEFORE_PRUNE) return;
  for (const [id, at] of eventSubStreamOfflineAt) {
    if (nowMs - at > EVENTSUB_OFFLINE_STALE_MS) {
      eventSubStreamOfflineAt.delete(id);
    }
  }
}

// 第 6 輪審查 EJ：防抖窗口與 shouldEmit* 從 update-live-status 搬來，EventSub 推播前也要過。
// stream.online 防抖：同一頻道在此窗口內不重複發送通知，避免假 offline/online 造成重複 toast
export const STREAM_ONLINE_DEBOUNCE_MS = Number(
  process.env.STREAM_ONLINE_DEBOUNCE_MS || 10 * 60 * 1000 // 預設 10 分鐘
);
// 第 6 輪審查 CZ/DD：stream.offline 短防抖；開台寫入成功時會重置（見 markStreamOnlineTransition），
// 窗口只擋「沒有新的開台寫入卻重複關台」。
export const STREAM_OFFLINE_DEBOUNCE_MS = Number(
  process.env.STREAM_OFFLINE_DEBOUNCE_MS || 3 * 60 * 1000 // 預設 3 分鐘
);

/**
 * 第 6 輪審查 EJ：任一來源推 stream.online 前呼叫；窗口內已有任一來源推過就回傳 false。
 * 回傳 true 時同時佔用防抖額度。
 */
export function shouldEmitStreamOnline(channelId: string, nowMs: number = Date.now()): boolean {
  // 清理過期記錄，避免 Map 無限成長
  if (streamOnlineLastEmittedAt.size > MAX_ENTRIES_BEFORE_PRUNE) {
    const staleBefore = nowMs - STREAM_ONLINE_DEBOUNCE_MS * 2;
    for (const [id, emittedAt] of streamOnlineLastEmittedAt) {
      if (emittedAt < staleBefore) {
        streamOnlineLastEmittedAt.delete(id);
      }
    }
  }

  const lastEmittedAt = streamOnlineLastEmittedAt.get(channelId) ?? 0;
  if (nowMs - lastEmittedAt < STREAM_ONLINE_DEBOUNCE_MS) {
    return false;
  }

  streamOnlineLastEmittedAt.set(channelId, nowMs);
  return true;
}

/** 第 6 輪審查 EJ：任一來源推 stream.offline 前呼叫（同頻道窗口內只推一次）。 */
export function shouldEmitStreamOffline(channelId: string, nowMs: number = Date.now()): boolean {
  if (streamOfflineLastEmittedAt.size > MAX_ENTRIES_BEFORE_PRUNE) {
    const staleBefore = nowMs - STREAM_OFFLINE_DEBOUNCE_MS * 2;
    for (const [id, emittedAt] of streamOfflineLastEmittedAt) {
      if (emittedAt < staleBefore) {
        streamOfflineLastEmittedAt.delete(id);
      }
    }
  }

  const lastEmittedAt = streamOfflineLastEmittedAt.get(channelId) ?? 0;
  if (nowMs - lastEmittedAt < STREAM_OFFLINE_DEBOUNCE_MS) {
    return false;
  }

  streamOfflineLastEmittedAt.set(channelId, nowMs);
  return true;
}

/**
 * 第 6 輪審查 EJ：開台已實際寫入 DB（isLive false→true）。下一次關台是新的狀態轉換，
 * 重置 offline 防抖與 EventSub 下播記錄。不佔 online 防抖額度（由 shouldEmitStreamOnline 決定）。
 */
export function markStreamOnlineTransition(channelId: string): void {
  streamOfflineLastEmittedAt.delete(channelId);
  eventSubStreamOfflineAt.delete(channelId);
}

/**
 * 第 6 輪審查 EJ：EventSub 下播已實際寫入且本次確實推播時才記錄下播時間（供 Helix 寬限判斷）。
 * Helix 已先處理過的晚到下播不可呼叫，否則會擋掉寬限窗口內真正的重新開台。
 */
export function markEventSubStreamOffline(channelId: string, nowMs: number = Date.now()): void {
  pruneEventSubOffline(nowMs);
  eventSubStreamOfflineAt.set(channelId, nowMs);
}

/** 測試／模擬用：EventSub 開台已寫入 DB 並推播：佔用 online 防抖額度，下一次下播視為新的狀態轉換。 */
export function recordEventSubStreamOnline(channelId: string, nowMs: number = Date.now()): void {
  streamOnlineLastEmittedAt.set(channelId, nowMs);
  streamOfflineLastEmittedAt.delete(channelId);
  eventSubStreamOfflineAt.delete(channelId);
}

/** 測試／模擬用：EventSub 下播已寫入 DB 並推播：佔用 offline 防抖額度，並記錄下播時間供 Helix 寬限判斷。 */
export function recordEventSubStreamOffline(channelId: string, nowMs: number = Date.now()): void {
  pruneEventSubOffline(nowMs);
  streamOfflineLastEmittedAt.set(channelId, nowMs);
  eventSubStreamOfflineAt.set(channelId, nowMs);
}

export function getLastEventSubStreamOfflineAt(channelId: string): number | undefined {
  return eventSubStreamOfflineAt.get(channelId);
}

/** 輪詢 job 寫入開台成功後清掉 EventSub 下播記錄（已是新的狀態轉換）。 */
export function clearEventSubStreamOffline(channelId: string): void {
  eventSubStreamOfflineAt.delete(channelId);
}

/** 測試用：清空所有記錄 */
export function resetStreamTransitionTracker(): void {
  streamOnlineLastEmittedAt.clear();
  streamOfflineLastEmittedAt.clear();
  eventSubStreamOfflineAt.clear();
}
