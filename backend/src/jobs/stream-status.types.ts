import type { Prisma } from "@prisma/client";

/**
 * stream-status 共用型別與結果形狀。
 */

// select 單一來源，列型別由 Prisma 推導，nullability 跟 schema 走。
export const monitoredChannelSelect = {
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
} satisfies Prisma.ChannelSelect;

export type MonitoredChannel = Prisma.ChannelGetPayload<{
  select: typeof monitoredChannelSelect;
}>;

export const activeStreamSessionSelect = {
  id: true,
  channelId: true,
  twitchStreamId: true,
  startedAt: true,
  avgViewers: true,
  peakViewers: true,
  title: true,
  category: true,
} satisfies Prisma.StreamSessionSelect;

export type ActiveStreamSession = Prisma.StreamSessionGetPayload<{
  select: typeof activeStreamSessionSelect;
}>;

export interface StreamStatusResult {
  checked: number;
  online: number;
  offline: number;
  /** 只計真正新建的 session；重開舊場計 reopenedSessions */
  newSessions: number;
  /** 重開已結束的舊 session（endedAt 有值）數；沿用仍開著的不計 */
  reopenedSessions: number;
  endedSessions: number;
  /** 查詢失敗而跳過的頻道數（保持原狀態，不結束 session、不停監聽） */
  skipped: number;
  /**
   * 本輪結果整體不可靠：需補抓的頻道查詢全部失敗，或記憶體超限
   * 整輪未跑。部分批次失敗看 skipped（原註解「任何批次失敗」
   * 與實作矛盾，部分失敗已由 skipped + recordJobRun failed 表達）。
   */
  degraded: boolean;
}

/** job-status 計數，不進 StreamStatusResult（回傳形狀不變）。 */
export interface StreamStatusRunStats {
  channelFailures: number;
  timeoutSkipped: number;
  /** 處理途中頻道被停用、中止建 session 數；進 recordJobRun notFound
   * （不算成功不算失敗，停用是正常競態，不降級 outcome） */
  abortedUnmonitored: number;
  /** 看門狗 log 用的目前階段 */
  stage: string;
  lastError: unknown;
}

export function emptyStreamStatusResult(degraded = false): StreamStatusResult {
  return {
    checked: 0,
    online: 0,
    offline: 0,
    newSessions: 0,
    reopenedSessions: 0,
    endedSessions: 0,
    skipped: 0,
    degraded,
  };
}

export interface LiveStreamInfo {
  id: string;
  userId: string;
  userName: string;
  title: string;
  gameName: string;
  viewerCount: number;
  startedAt: Date;
}

/** createStreamSession 結果，呼叫端據此計數（見 handleLiveChannel）。 */
export type CreateSessionOutcome = "created" | "reopened" | "alreadyOpen" | "aborted";

/** XC 拆分：逐頻道處理共用狀態，result/runStats 一律就地修改（並行計數）。 */
export interface ChannelProcessContext {
  result: StreamStatusResult;
  runStats: StreamStatusRunStats;
  isTimedOut: () => boolean;
  sampleThisRun: boolean;
  liveStreamMap: Map<string, LiveStreamInfo>;
  activeSessionMap: Map<string, ActiveStreamSession>;
  failedChannelIdSet: Set<string>;
}
