/**
 * Heartbeat ingest 共用型別（拆分自 heartbeat-ingest.service）。
 * 零 import 的 leaf 模組。HeartbeatSegment/TimeInterval 為內部型別，
 * facade 不 re-export。
 */

// wire 形狀以 types/heartbeat-contract 契約為準（與
// extension 鏡像逐字相同），此處只留既有名稱別名。
import type { ExtensionHeartbeatDedup, ViewerChannelDailyStat } from "@prisma/client";

import type { HeartbeatRequestPayload } from "../../types/heartbeat-contract";

export type HeartbeatBody = HeartbeatRequestPayload;

export interface PendingHeartbeat {
  dedupKey: string;
  viewerId: string;
  channelId: string;
  heartbeatTimestamp: Date;
  date: Date;
  watchSeconds: number;
  // 實際觀看結束時間（區段起點 + 計入秒數），寫進 lifetime
  // lastWatchedAt。不能用伺服器收到時間：pending 重送 / buffer 延遲 flush 時
  // 會把幾小時前的觀看記成「剛剛」。
  lastWatchedAt: Date;
  // 伺服器收到請求的時間，只給 requeue backstop 判斷「在 buffer 裡待超過 24h」用。
  receivedAt: Date;
}

export interface TimeInterval {
  startMs: number;
  endMs: number;
}

export type ExistingDedupInterval = Pick<
  ExtensionHeartbeatDedup,
  "viewerId" | "channelId" | "heartbeatTimestamp" | "durationSeconds"
>;

// upsert RETURNING 與寫入前舊值的差；old/new 為聚合欄位非模型欄位。
export type DailyStatDelta = Pick<ViewerChannelDailyStat, "viewerId" | "channelId" | "date"> & {
  oldWatchSeconds: number;
  newWatchSeconds: number;
};

export interface LifetimeIncrement {
  viewerId: string;
  channelId: string;
  lastWatchedAt: Date;
  watchMinutes: number;
}

// flushEntries 階段 1：取 advisory lock + 資格過濾。必須是 tx 的第一個

export type HeartbeatIngestResult =
  | { kind: "shutting-down" }
  | { kind: "paused" }
  | { kind: "invalid"; message: string }
  | { kind: "stale" }
  | { kind: "deduped" }
  | { kind: "channel-not-tracked" }
  | { kind: "buffer-full" }
  | { kind: "accepted" };

export interface HeartbeatSegment {
  kind: "segment";
  channelName: string;
  heartbeatTimestamp: Date;
  duration: number;
  startMs: number;
  countableDuration: number;
}
