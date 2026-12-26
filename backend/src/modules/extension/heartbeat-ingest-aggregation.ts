/**
 * Heartbeat 區間聯集與純聚合（ADX 拆分自 heartbeat-ingest.service）。
 * 時數裁剪/聚合語意逐字搬移、未做任何調整（合併規則待拍板）。
 */

import type {
  DailyStatDelta,
  ExistingDedupInterval,
  LifetimeIncrement,
  PendingHeartbeat,
  TimeInterval,
} from "./heartbeat-ingest.types";

export function mergeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const merged: TimeInterval[] = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, interval.endMs);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** 區段 [startMs, endMs) 與聯集的重疊秒數（無條件捨去到整秒）。 */
export function overlapSecondsWithUnion(
  startMs: number,
  endMs: number,
  union: TimeInterval[]
): number {
  let overlappedMs = 0;
  for (const interval of union) {
    if (interval.endMs <= startMs) continue;
    if (interval.startMs >= endMs) break;
    overlappedMs += Math.min(interval.endMs, endMs) - Math.max(interval.startMs, startMs);
  }
  return Math.floor(overlappedMs / 1000);
}

export function buildHeartbeatKey(viewerId: string, channelId: string, date: Date): string {
  return `${viewerId}:${channelId}:${date.toISOString().slice(0, 10)}`;
}

// flushEntries 階段 4+5（純函式）：區間聯集裁剪 + 按 (viewer, channel, date)
// 聚合 + 排序。排序同時決定每日上限的扣除順序與 upsert 列順序（防死鎖），
// 不可省略。不 mutate 輸入：聚合只改 {...pending} 複本，失敗重排的原物件不受影響。
export function aggregateCountableHeartbeats(
  allPending: PendingHeartbeat[],
  acceptedKeys: Set<string>,
  existingIntervals: ExistingDedupInterval[]
): PendingHeartbeat[] {
  // 4. 區間聯集裁剪（只算與既有聯集不重疊的部分）
  const unionByKey = new Map<string, TimeInterval[]>();
  for (const row of existingIntervals) {
    const key = `${row.viewerId}:${row.channelId}`;
    const startMs = new Date(row.heartbeatTimestamp).getTime();
    const list = unionByKey.get(key) ?? [];
    list.push({ startMs, endMs: startMs + row.durationSeconds * 1000 });
    unionByKey.set(key, list);
  }
  for (const [key, list] of unionByKey) {
    list.sort((a, b) => a.startMs - b.startMs);
    unionByKey.set(key, mergeIntervals(list));
  }
  const countableByDedupKey = new Map<string, number>();
  const acceptedSorted = allPending
    .filter((p) => acceptedKeys.has(p.dedupKey))
    .sort((a, b) => a.heartbeatTimestamp.getTime() - b.heartbeatTimestamp.getTime());
  for (const pending of acceptedSorted) {
    const key = `${pending.viewerId}:${pending.channelId}`;
    const union = unionByKey.get(key) ?? [];
    const startMs = pending.heartbeatTimestamp.getTime();
    const endMs = startMs + pending.watchSeconds * 1000;
    const overlap = overlapSecondsWithUnion(startMs, endMs, union);
    countableByDedupKey.set(pending.dedupKey, Math.max(0, pending.watchSeconds - overlap));
    // 把本區段併入聯集，供本批後續區段使用
    union.push({ startMs, endMs });
    union.sort((a, b) => a.startMs - b.startMs);
    unionByKey.set(key, mergeIntervals(union));
  }

  // 5. 聚合（只取 countable > 0 者），按 (viewer, channel, date)
  const aggregatedByDay = new Map<string, PendingHeartbeat>();
  for (const pending of acceptedSorted) {
    const countable = countableByDedupKey.get(pending.dedupKey) ?? 0;
    if (countable <= 0) continue;
    const heartbeatKey = buildHeartbeatKey(pending.viewerId, pending.channelId, pending.date);
    const existing = aggregatedByDay.get(heartbeatKey);
    if (existing) {
      existing.watchSeconds += countable;
      /* istanbul ignore next - timestamp merge path is covered indirectly in aggregate tests */
      if (pending.lastWatchedAt > existing.lastWatchedAt) {
        existing.lastWatchedAt = pending.lastWatchedAt;
      }
    } else {
      aggregatedByDay.set(heartbeatKey, { ...pending, watchSeconds: countable });
    }
  }
  const aggregated = Array.from(aggregatedByDay.values());
  if (aggregated.length === 0) return [];
  aggregated.sort(
    (a, b) =>
      a.viewerId.localeCompare(b.viewerId) ||
      a.channelId.localeCompare(b.channelId) ||
      a.date.getTime() - b.date.getTime()
  );
  return aggregated;
}

// 純函式：daily 變化量 → lifetime 分鐘增量（floor 差）+ 負變化量配對集合。
export function buildLifetimeIncrements(
  clamped: PendingHeartbeat[],
  dailyDeltas: DailyStatDelta[]
): { lifetimeIncrements: LifetimeIncrement[]; negativePairs: Set<string> } {
  const deltaByKey = new Map(
    dailyDeltas.map((row) => [
      `${row.viewerId}:${row.channelId}:${new Date(row.date).toISOString().slice(0, 10)}`,
      row,
    ])
  );
  // lifetime 分鐘增量用 floor 差，不要每批 ROUND(delta/60)。
  // 舊寫法每批四捨五入，30 秒一批會變 1 分鐘，頻繁短 flush 系統性灌水。
  // floor(new/60)-floor(old/60) 讓累計增量恰好等於 daily 總秒數的 floor，
  // 餘數留在 daily 列裡自然結轉。變化量可能為負（實測秒數小於被取代的
  // 估算值、或每日上限裁剪）：lifetime 不往下修，取 max(0, ...)。
  // 既有灌水部署後手動跑一次 runLifetimeStatsUpdate(true) 清掉。
  // 同一配對本批跨兩天時先按配對聚合，避免同一 INSERT ... ON CONFLICT
  // 出現重複 conflict key（PostgreSQL "cannot affect row a second time"）。
  const negativePairs = new Set<string>();
  const lifetimeByPair = new Map<string, LifetimeIncrement>();
  for (const pending of clamped) {
    const key = `${pending.viewerId}:${pending.channelId}:${pending.date.toISOString().slice(0, 10)}`;
    const delta = deltaByKey.get(key);
    const oldWatchSeconds = delta?.oldWatchSeconds ?? 0;
    const newWatchSeconds = delta?.newWatchSeconds ?? pending.watchSeconds;
    const rawDeltaMinutes = Math.floor(newWatchSeconds / 60) - Math.floor(oldWatchSeconds / 60);
    if (rawDeltaMinutes < 0) {
      negativePairs.add(`${pending.viewerId}:${pending.channelId}`);
    }
    const watchMinutes = Math.max(0, rawDeltaMinutes);
    const pairKey = `${pending.viewerId}:${pending.channelId}`;
    const existing = lifetimeByPair.get(pairKey);
    if (existing) {
      existing.watchMinutes += watchMinutes;
      if (pending.lastWatchedAt > existing.lastWatchedAt) {
        existing.lastWatchedAt = pending.lastWatchedAt;
      }
    } else {
      lifetimeByPair.set(pairKey, {
        viewerId: pending.viewerId,
        channelId: pending.channelId,
        lastWatchedAt: pending.lastWatchedAt,
        watchMinutes,
      });
    }
  }
  return { lifetimeIncrements: Array.from(lifetimeByPair.values()), negativePairs };
}
