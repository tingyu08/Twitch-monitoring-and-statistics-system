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

/** EventSub 開台已寫入 DB 並推播：佔用 online 防抖額度，下一次下播視為新的狀態轉換。 */
export function recordEventSubStreamOnline(channelId: string, nowMs: number = Date.now()): void {
  streamOnlineLastEmittedAt.set(channelId, nowMs);
  streamOfflineLastEmittedAt.delete(channelId);
  eventSubStreamOfflineAt.delete(channelId);
}

/** EventSub 下播已寫入 DB 並推播：佔用 offline 防抖額度，並記錄下播時間供 Helix 寬限判斷。 */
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
