import { prisma, isConnectionReady, warmupConnection } from "../db/prisma";
import { Prisma } from "@prisma/client";

import { webSocketGateway } from "../services/websocket.gateway";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { cacheManager } from "../utils/cache-manager";
import { memoryMonitor } from "../utils/memory-monitor";
import { readEnv } from "../config/env-schema";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { CacheTags, WriteGuardKeys } from "../constants";
import {
  STREAM_OFFLINE_DEBOUNCE_MS,
  STREAM_ONLINE_DEBOUNCE_MS,
  getLastEventSubStreamOfflineAt,
  markStreamOnlineTransition,
  shouldEmitStreamOffline,
  shouldEmitStreamOnline as shouldEmitSharedStreamOnline,
} from "../utils/stream-transition-tracker";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";

import cron from "node-cron";
import type { ScheduledTask } from "node-cron";

// 防止重複執行的鎖
let isRunning = false;

// P0 Optimization: 只在必要時更新 lastLiveCheckAt，減少 80% 資料庫寫入
const LAST_CHECK_UPDATE_INTERVAL_MS = 5 * 60 * 1000; // 5 分鐘

// 每分鐘第 30 秒執行（不是每 30 秒）。
// 目的：錯開多數整分鐘觸發的 job，降低同秒 DB/Twitch API 峰值競爭。
const UPDATE_LIVE_STATUS_CRON = process.env.UPDATE_LIVE_STATUS_CRON || "30 * * * * *";
const CRON_JITTER_MAX_MS = readEnv("UPDATE_LIVE_STATUS_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "update-live-status";

// YR：本 job 每分鐘觸發、沒有整輪逾時旗標，任一 await 永不返回時
// isRunning 永久卡住、後續 cron 靜默略過。比照 stream-status YL
// 定案：唯讀 await（warmupConnection、groupBy、findMany 分頁）加
// withTimeout 讓該輪自己結束；寫入不可 race（write guard 串行下
// 新輪第一次寫入照樣卡、舊輪復活可能以舊快照寫入並推播），卡住
// 由看門狗記 JOB_STUCK failure 讓 health 看得見，但不強制釋放
// isRunning。150 秒約 2.5 個 cron 週期：正常輪應在
// 1 分鐘內完成，Helix 全失敗（每批 15 秒）的大輪次可能合法超過，
// 慢輪結束的 recordJobRun 會覆寫看門狗紀錄（processedCount=0
// 不記錄的路徑除外）。UPDATE_LIVE_STATUS_CRON 調慢時須一併放大。
// YZ（YU 後）：等鎖不再永久卡，但也不是 20 秒就結束——
// lock_timeout 預設 20 秒（DB_LOCK_TIMEOUT_MS，每次取鎖分開計時、
// 多列語句可累加）以 55P03 回錯，55P03 是 transient，guard 內
// retryDatabaseOperation 共 4 次嘗試，每個寫入子批約 84 秒才放棄
// 並續跑下一批；整表被鎖時一個 API 批（≤100 頻道、子批 15）
// 約 11 分鐘，看門狗仍會觸發，但鎖不釋放也會自行結束、不需重啟。
// 唯讀等鎖同理：55P03 先於 30 秒 withTimeout 回來並重試，約 84 秒。
// 需人工處理的範圍縮小為：語句執行中卡死（刻意未設
// statement_timeout，見 pool-config）、非 DB await 永不返回、
// lock_timeout 未生效（env 設 0 且 role 無預設，或 PgBouncer
// 忽略 startup 參數）。
// 殘餘：withTimeout 不取消底層查詢；等鎖者被 DB 回錯後釋放連線，
// 執行中卡死者仍占連線池連線（本 job 每分鐘至多多占一條，
// /api/health、keep-alive 等其他放棄查詢者也會占），池滿後取得
// 連線逾時（4 秒）同樣會被重試放大。
const JOB_STUCK_MS = 150 * 1000;

// 活躍頻道判斷窗口（超過此時間未開台則進入低頻輪詢）
const SLOW_POLL_GROUPS = 5;
const MAX_SLOW_POLL_GROUPS = 12;
const TARGET_SLOW_CHANNELS_PER_CYCLE = 250;
const MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE = 300;
const BASE_API_BATCH_SIZE = 100;
const CHANNEL_QUERY_BATCH_SIZE = 500;
const CHANNEL_UPDATE_MIN_INTERVAL_MS = readEnv("CHANNEL_UPDATE_MIN_INTERVAL_MS");
// STREAM_ONLINE/OFFLINE_DEBOUNCE_MS 與 shouldEmit* 已搬到
// utils/stream-transition-tracker，EventSub 推播前也走同一套防抖。
// Helix 與 EventSub 的寬限期。Helix /streams 有數十秒到數分鐘延遲：
// - 剛開台（currentStreamStartedAt 距今未滿此窗口）時 Helix 說下播 → 視為 Helix 尚未收錄，先不下播；
// - EventSub 剛下播（窗口內）時 Helix 仍回傳同一場（startedAt 不晚於下播時間）→ 視為過時資料，不開台。
// stream.online/offline 防抖記錄改放 utils/stream-transition-tracker，與 EventSub 推播共用。
const STREAM_TRANSITION_GRACE_MS = readEnv("STREAM_TRANSITION_GRACE_MS"); // 預設 3 分鐘
let slowPollIndex = 0;
const channelUpdateLastEmittedAt = new Map<string, number>();
// XG：重啟抑制改看開台時間，不再用「第一輪」旗標。server 入口靜態
// 載入 jobs/index 再載入本模組（listen 之前求值），故模組載入時間
// 約等於程序啟動時間；startedAt 不晚於此的場次是停機前/停機期間就
// 已開台，偵測到時只推狀態不通知（notify:false），避免重啟 toast
// 爆炸。舊旗標在 finally 無條件翻掉：DB 未就緒、groupBy 失敗、
// 空清單、慢速組未命中等沒真掃描也翻，且首輪只掃一個慢速輪詢組，
// 其他組停機期間開台的頻道後幾輪仍補發通知。以 startedAt 判定與
// 掃描成功與否、分組、adaptive 組數變動都無關；啟動後才開台的場次
// 即使晚幾輪才被掃到也照常通知（XP 另加年齡上限，見下）。代價：
// 部署前幾分鐘才開台、慢速輪詢還沒掃到的頻道也會被抑制，符合
// 「不補發」意圖。
export const MODULE_LOADED_AT_MS = Date.now();

// XM：下播重啟抑制（XG 殘餘）。Helix 沒有下播時間，停機期間已下播、
// DB 仍 isLive=true 的頻道，首掃會一次爆下播 toast。判定：前一場
// currentStreamStartedAt 不晚於模組載入（重啟前場次），且本程序還沒
// 從 Helix 看到該頻道在線，視為停機期間下播，只寫 DB/清快取不推
// toast。純 startedAt 規則不行：首掃確認在線的頻道數小時後真下播
// 也會被誤殺；純 lastLiveCheckAt 也不行：寬限跳過的頻道仍會被寫
// 檢查時間（沒看到在線也變新），且 EventSub online 不寫該欄。
//
// XP：程序內長時間中斷（DB 斷線/熔斷/Helix 全失敗/記憶體守衛/程序
// 凍結數小時）恢復後，中斷期間開台/下播同理分批爆 toast。辯論否決
// 全域 observation epoch：成功觀察定義無正確全域版本——嚴格零失敗
// 在持續部分失敗（每輪一批失敗）下永不成立，epoch 每輪前移到 now
// 會讓健康批次開台永久靜音；寬鬆定義又漏掉失敗子集；Set 清一次在
// 記憶體守衛下被同輪 classify 加回而漏抑制、每次清又誤殺部分恢復
// 期間的真下播。改逐頻道觀察時間：開台看 startedAt 年齡、下播看
// 最後在線觀察間隔，觀察是否中斷本來就是逐頻道的事，部分失敗、
// 空清單、單輪超久、時鐘倒退都不需特判。門檻分開定：開台 30 分鐘
// （慢速組一圈 5-12 分鐘、adaptive 組數抖動與開台寫入失敗等下一圈
// 重試可達約 22 輪，再加 Helix 收錄延遲；15/20 分鐘會誤殺健康慢速
// 組），下播 15 分鐘（live 頻道每輪必掃，正常間隔 1-2 分鐘；熔斷
// 一次暫停 5 分鐘加觸發前失敗輪次約 9 分鐘不觸發，連兩次才抑制）。
// 兩門檻都以每分鐘 cron 為前提，UPDATE_LIVE_STATUS_CRON 調慢時須
// 一併放大，否則慢速組開台會被誤殺。殘餘（接受）：長中斷恢復時
// 30 分鐘內開台者仍補發（分散在一圈慢速組內）、15 分鐘內下播者
// 同輪補發、恢復前幾分鐘真下播被抑制（Helix 無下播時間無法分辨，
// 與 XM 載入後首掃前下播被抑制對稱）；Helix 延遲誤報在線者會更新
// 觀察時間、稍後補 toast，數量少接受；不 broadcast 時前端靠
// refetch（前景連線約 60 秒）才更新下播狀態，送 notify:false 須先
// 改前端（SocketProvider 目前不看 notify 一律 toast），列後續選項。
// EventSub 真事件走自己路徑，不經此抑制；抑制不 seed 共用防抖。
export const STREAM_ONLINE_STALE_MS = 30 * 60 * 1000;
export const STREAM_OFFLINE_OBSERVATION_GAP_MS = 15 * 60 * 1000;
// XP：逐頻道最後一次從 Helix 看到在線的時刻（XM 的 Set 改時間戳）。
// 不刪除不 prune，上限為曾在線的監控頻道數（同
// channelUpdateLastEmittedAt 量級）。
const lastObservedLiveAt = new Map<string, number>();

type MonitoredChannelRow = {
  id: string;
  twitchChannelId: string;
  channelName: string;
  isLive: boolean;
  lastLiveCheckAt: Date | null;
  currentViewerCount: number | null;
  currentTitle: string | null;
  currentGameName: string | null;
  currentStreamStartedAt: Date | null;
};

type ChangedChannelUpdate = {
  channelId: string;
  channelName: string;
  twitchId: string;
  wasLive: boolean;
  isLive: boolean;
  firstCheck: boolean;
  /** XM：轉換前 DB 的 currentStreamStartedAt（下播時 startedAt 為 null，前一場開台時間靠此欄） */
  previousStartedAt: Date | null;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

type LiveChannelUpdate = {
  channelId: string;
  twitchId: string;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

type MergedChannelUpdate = {
  twitchId: string;
  isLive?: boolean;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

type HelixStreamSnapshot = {
  userId: string;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date;
};

/** 本輪唯讀設定（WP：與可變狀態分開，避免 context 掩蓋資料流） */
type LiveStatusRunConfig = {
  now: Date;
  adaptiveSlowPollGroups: number;
  slowPollIndex: number;
};

/** 本輪可變狀態：processLiveStatusBatch 修改，invalidateFollowedChannelsListIfDirty 清 dirty */
type LiveStatusRunState = {
  checkUpdateBudget: number;
  followedChannelsListDirty: boolean;
  updateSuccessCount: number;
  updateFailCount: number;
  totalChangedUpdates: number;
  liveCount: number;
  offlineCount: number;
  onlineChanges: number;
  offlineChanges: number;
  skippedBatchCount: number;
  /** WV（ERR-2）：整批查詢/處理失敗跳過的頻道數（skippedBatchCount 是批數） */
  skippedChannelCount: number;
  /** WV（ERR-2）：記憶體超限 break 未寫入的頻道數，不可算成功 */
  memorySkippedCount: number;
  lastError: unknown;
};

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

function getPollGroup(channelId: string, groups: number): number {
  let sum = 0;
  for (let i = 0; i < channelId.length; i++) {
    sum += channelId.charCodeAt(i);
  }
  return Math.abs(sum) % groups;
}

function getAdaptiveSlowPollGroups(slowChannelCount: number): number {
  const dynamicGroups = Math.ceil(slowChannelCount / TARGET_SLOW_CHANNELS_PER_CYCLE);
  return Math.max(
    SLOW_POLL_GROUPS,
    Math.min(MAX_SLOW_POLL_GROUPS, dynamicGroups || SLOW_POLL_GROUPS)
  );
}

export function getApiBatchSize(scannedCount: number): number {
  return scannedCount > 2000 ? 60 : scannedCount > 1000 ? 80 : BASE_API_BATCH_SIZE;
}

/**
 * XG：場次是否在模組載入（約程序啟動）之前就已開台。邊界含等號、
 * 不加寬限：寬限往少抑制方向加等於補發停機最後幾分鐘的開台；
 * Helix started_at 與本機時鐘 skew 的影響窗口約 1 秒。null/undefined/
 * Invalid Date 回 false（不抑制、走共用防抖）：開台分支型別上必為
 * Date，萬一上游欄位壞掉，多幾則 toast 好過永久靜音沒人發現。
 */
export function isStreamStartedBeforeModuleLoad(
  startedAt: Date | null | undefined,
  cutoffMs: number = MODULE_LOADED_AT_MS
): boolean {
  const startedAtMs = startedAt?.getTime();
  return startedAtMs !== undefined && startedAtMs <= cutoffMs;
}

/**
 * XP：開台是否屬過期補發——重啟前已開台（XG），或偵測時年齡已超過
 * STREAM_ONLINE_STALE_MS（程序內長中斷期間開台、或寫入失敗/慢速組
 * 延遲過久才偵測到）。邊界嚴格大於：剛好 30 分鐘照常通知。
 * null/Invalid/未來時間不抑制（比照 XG：上游欄位壞掉或時鐘 skew 時
 * 多一則 toast 好過靜音）。
 */
export function shouldSuppressStaleOnline(
  startedAt: Date | null | undefined,
  nowMs: number
): boolean {
  const startedAtMs = startedAt?.getTime();
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) {
    return false;
  }
  return startedAtMs <= MODULE_LOADED_AT_MS || nowMs - startedAtMs > STREAM_ONLINE_STALE_MS;
}

function shouldEmitStreamOnline(channelId: string, nowMs: number, startedAt: Date | null): boolean {
  // XG/XP：重啟前已開台或年齡過期的場次不通知，且不 seed 防抖
  // Map——同一場再被偵測到時 startedAt 判定本來就會再擋，seed 只會
  // 誤擋防抖窗口內真的重開台與 EventSub 真事件（使用者從沒收過
  // 這個頻道的通知）。
  if (shouldSuppressStaleOnline(startedAt, nowMs)) {
    return false;
  }
  // 防抖本體與 EventSub 共用
  return shouldEmitSharedStreamOnline(channelId, nowMs);
}

/**
 * XM/XP：下播是否屬停機/長中斷期間的補發。Helix 無下播時間，以
 * 「最後一次證實在線的時刻」推估：最後在線觀察（lastObservedLiveAt）
 * 與前一場開台時間（previousStartedAt，EventSub 寫入、Helix 從未
 * 看到時是唯一證據）取較新者，距今超過
 * STREAM_OFFLINE_OBSERVATION_GAP_MS 才抑制（邊界嚴格大於）。
 * 例外維持 XM 原語意：從未觀察到在線且前一場在載入前開台，一律
 * 抑制（重啟後首掃，不看距載入多久）。兩種證據都沒有（null/Invalid
 * 且未觀察）不抑制：資料異常多一則 toast 好過靜音。時鐘倒退時
 * 間隔為負、不抑制，下次觀察覆寫即修復。
 */
export function shouldSuppressStaleOffline(
  channelId: string,
  previousStartedAt: Date | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const observedAtMs = lastObservedLiveAt.get(channelId);
  const startedAtMs = previousStartedAt?.getTime();
  const startedMs =
    startedAtMs !== undefined && Number.isFinite(startedAtMs) ? startedAtMs : undefined;
  if (observedAtMs === undefined && startedMs === undefined) {
    return false;
  }
  if (observedAtMs === undefined && startedMs !== undefined && startedMs <= MODULE_LOADED_AT_MS) {
    return true;
  }
  const lastProvenLiveAtMs = Math.max(observedAtMs ?? -Infinity, startedMs ?? -Infinity);
  return nowMs - lastProvenLiveAtMs > STREAM_OFFLINE_OBSERVATION_GAP_MS;
}

/** XP：測試隔離用（比照 resetJobStatusForTests 等前例） */
export function resetLastObservedLiveAtForTests(): void {
  lastObservedLiveAt.clear();
}

/**
 * Helix 結果與 EventSub/剛寫入的狀態衝突、且仍在寬限期內時回傳 true，
 * 呼叫端應跳過本輪狀態轉換。
 */
export function isHelixTransitionWithinGrace(
  channel: Pick<MonitoredChannelRow, "id" | "isLive" | "currentStreamStartedAt">,
  stream: { startedAt?: Date | null } | undefined,
  nowMs: number
): boolean {
  if (channel.isLive && !stream) {
    const startedAtMs = channel.currentStreamStartedAt?.getTime();
    return startedAtMs !== undefined && nowMs - startedAtMs < STREAM_TRANSITION_GRACE_MS;
  }
  if (!channel.isLive && stream) {
    const offlineAt = getLastEventSubStreamOfflineAt(channel.id);
    if (offlineAt === undefined || nowMs - offlineAt >= STREAM_TRANSITION_GRACE_MS) {
      return false;
    }
    // Helix 的場次在 EventSub 下播之後才開始 → 真的重新開台，不擋
    const streamStartedMs = stream.startedAt?.getTime();
    return streamStartedMs === undefined || streamStartedMs <= offlineAt;
  }
  return false;
}

function shouldEmitChannelUpdate(channelId: string, force: boolean, nowMs: number): boolean {
  if (channelUpdateLastEmittedAt.size > 50000) {
    const staleBefore = nowMs - CHANNEL_UPDATE_MIN_INTERVAL_MS * 10;
    for (const [id, emittedAt] of channelUpdateLastEmittedAt) {
      if (emittedAt < staleBefore) {
        channelUpdateLastEmittedAt.delete(id);
      }
    }
  }

  if (force) {
    channelUpdateLastEmittedAt.set(channelId, nowMs);
    return true;
  }

  const lastEmittedAt = channelUpdateLastEmittedAt.get(channelId) ?? 0;
  if (nowMs - lastEmittedAt < CHANNEL_UPDATE_MIN_INTERVAL_MS) {
    return false;
  }

  channelUpdateLastEmittedAt.set(channelId, nowMs);
  return true;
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

async function fetchMonitoredChannelBatch(cursorId?: string): Promise<MonitoredChannelRow[]> {
  // YR：唯讀查詢在 retry 內層加逾時（TimeoutError 不屬 transient、
  // 不重試，也不留背景重試迴圈）；被放棄的讀取之後不會寫入。
  return retryDatabaseOperation(() =>
    withTimeout(
      prisma.channel.findMany({
        where: {
          twitchChannelId: { not: "" },
          isMonitored: true,
          ...(cursorId ? { id: { gt: cursorId } } : {}),
        },
        select: {
          id: true,
          twitchChannelId: true,
          channelName: true,
          isLive: true,
          lastLiveCheckAt: true,
          currentViewerCount: true,
          currentTitle: true,
          currentGameName: true,
          currentStreamStartedAt: true,
        },
        orderBy: { id: "asc" },
        take: CHANNEL_QUERY_BATCH_SIZE,
      }),
      API_TIMEOUT_MS.LONG,
      "fetchMonitoredChannelBatch timed out"
    )
  ) as Promise<MonitoredChannelRow[]>;
}

/**
 * 場景 1: 只更新檢查時間（無狀態變化）
 */
async function updateChannelsCheckTimeOnly(
  checkUpdateCandidates: Array<{ id: string }>,
  now: Date,
  totalChannels: number
): Promise<void> {
  if (checkUpdateCandidates.length === 0) return;

  await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_CHECK_TIME, () =>
    retryDatabaseOperation(() =>
      prisma.channel.updateMany({
        where: {
          id: { in: checkUpdateCandidates.map((c) => c.id) },
          // cleanup 剛停用並清空的頻道不可被寫回檢查時間
          isMonitored: true,
        },
        data: {
          lastLiveCheckAt: now,
        },
      })
    )
  );

  logger.debug(
    "Jobs",
    `✅ 已更新 ${checkUpdateCandidates.length}/${totalChannels} 個頻道的檢查時間`
  );
}

/**
 * 合併狀態變更與 metadata 更新（WP 純函式）。順序是 changed 在前、
 * live 在後：Map 插入序決定寫入序，記憶體超限時先犧牲純 metadata；
 * 後者覆寫 metadata，isLive 僅在 boolean 時覆寫——純 metadata 更新的
 * isLive 必須保持 undefined（SQL 收到 NULL），填 true 會蓋掉期間
 * EventSub 寫入的下播。
 */
export function mergeChannelUpdates(
  changedUpdates: Array<MergedChannelUpdate>,
  liveUpdates: Array<Omit<MergedChannelUpdate, "isLive">>
): MergedChannelUpdate[] {
  const mergedUpdatesByTwitchId = new Map<string, MergedChannelUpdate>();

  for (const update of [...changedUpdates, ...liveUpdates]) {
    const nextIsLive =
      typeof (update as { isLive?: unknown }).isLive === "boolean"
        ? ((update as { isLive?: boolean }).isLive ?? undefined)
        : undefined;

    const existing = mergedUpdatesByTwitchId.get(update.twitchId);

    if (!existing) {
      mergedUpdatesByTwitchId.set(update.twitchId, {
        twitchId: update.twitchId,
        isLive: nextIsLive,
        viewerCount: update.viewerCount,
        title: update.title,
        gameName: update.gameName,
        startedAt: update.startedAt,
      });
      continue;
    }

    existing.viewerCount = update.viewerCount;
    existing.title = update.title;
    existing.gameName = update.gameName;
    existing.startedAt = update.startedAt;

    if (typeof nextIsLive === "boolean") {
      existing.isLive = nextIsLive;
    }
  }

  return Array.from(mergedUpdatesByTwitchId.values());
}

/**
 * 場景 2: 更新有變化的頻道（狀態變更 + 元數據更新）
 */
async function updateChannelsWithChanges(
  changedUpdates: ChangedChannelUpdate[],
  liveUpdates: LiveChannelUpdate[],
  checkUpdateCandidates: Array<{ id: string; twitchChannelId: string }>,
  changedTwitchIds: Set<string>,
  now: Date
): Promise<{
  successCount: number;
  failCount: number;
  memorySkippedCount: number;
  lastError: unknown;
  succeededTwitchIds: Set<string>;
}> {
  let successCount = 0;
  let failCount = 0;
  let memorySkippedCount = 0;
  let lastError: unknown;
  // 回傳實際寫入成功的 twitchId，呼叫端只對這些頻道推播開/關台。
  // 批次失敗或記憶體超限跳過的頻道 DB 仍是舊狀態，下一輪會再偵測到同一個變化；
  // 若此輪照樣推播，DB 持續寫不進去時就會每分鐘重複 toast。
  const succeededTwitchIds = new Set<string>();

  const combinedUpdates = mergeChannelUpdates(changedUpdates, liveUpdates);
  const TX_BATCH_SIZE = combinedUpdates.length > 800 ? 10 : combinedUpdates.length > 300 ? 12 : 15;

  for (let i = 0; i < combinedUpdates.length; i += TX_BATCH_SIZE) {
    // 記憶體保護：如果記憶體過高，中止剩餘更新
    if (memoryMonitor.isOverLimit()) {
      memorySkippedCount = combinedUpdates.length - i;
      logger.warn("Jobs", `記憶體超限，跳過剩餘 ${memorySkippedCount} 個頻道的 DB 更新`);
      break;
    }

    const batch = combinedUpdates.slice(i, i + TX_BATCH_SIZE);
    const batchIndex = Math.floor(i / TX_BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(combinedUpdates.length / TX_BATCH_SIZE);

    try {
      await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_BATCH_UPDATE, () =>
        retryDatabaseOperation(async () => {
          if (batch.length === 0) {
            return;
          }

          const values = batch.map((update) => {
            const isLiveValue = typeof update.isLive === "boolean" ? update.isLive : null;

            return Prisma.sql`(
              ${update.twitchId}::text,
              ${isLiveValue}::boolean,
              ${update.viewerCount}::integer,
              ${update.isLive !== false ? update.title : update.title || null}::text,
              ${update.isLive !== false ? update.gameName : update.gameName || null}::text,
              ${update.startedAt}::timestamptz,
              ${now}::timestamptz
            )`;
          });

          await prisma.$executeRaw(buildChangedChannelUpdateQuery(values));
        })
      );

      successCount += batch.length;
      for (const update of batch) {
        succeededTwitchIds.add(update.twitchId);
      }
    } catch (error) {
      failCount += batch.length;
      lastError = error;
      logger.error(
        "Jobs",
        `批次更新失敗 (${batchIndex}/${totalBatches}):`,
        error instanceof Error ? error.message : String(error)
      );
    }

    // 批次之間短暫延遲
    if (i + TX_BATCH_SIZE < combinedUpdates.length) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  // 更新未變化但需要更新檢查時間的頻道
  const unchangedChannelsNeedingUpdate = checkUpdateCandidates.filter(
    (c) => !changedTwitchIds.has(c.twitchChannelId)
  );

  if (unchangedChannelsNeedingUpdate.length > 0) {
    // 檢查時間只是輔助欄位，寫失敗不可往上拋。
    // 狀態批次已寫入成功，若這裡丟錯會讓呼叫端整輪跳過推播，
    // 而下一輪 DB 已是新狀態、不會再偵測到變化，開/關台通知就永久漏掉。
    try {
      await runWithWriteGuard(WriteGuardKeys.LIVE_STATUS_UNCHANGED_CHECK, () =>
        retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: {
              id: { in: unchangedChannelsNeedingUpdate.map((c) => c.id) },
              // 同上，停用頻道不可被寫回檢查時間
              isMonitored: true,
            },
            data: {
              lastLiveCheckAt: now,
            },
          })
        )
      );

      logger.debug(
        "Jobs",
        `✅ 已更新 ${unchangedChannelsNeedingUpdate.length} 個未變化頻道的檢查時間`
      );
    } catch (error) {
      logger.warn(
        "Jobs",
        `更新 ${unchangedChannelsNeedingUpdate.length} 個未變化頻道的檢查時間失敗:`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  return { successCount, failCount, memorySkippedCount, lastError, succeededTwitchIds };
}

export function buildChangedChannelUpdateQuery(values: ReturnType<typeof Prisma.sql>[]) {
  return Prisma.sql`
    WITH updates (
      "twitchChannelId",
      "isLiveValue",
      "viewerCount",
      "titleValue",
      "gameNameValue",
      "startedAtValue",
      "checkedAt"
    ) AS (
      VALUES ${Prisma.join(values)}
    )
    UPDATE channels
    SET
      "isLive" = COALESCE(
        (
          SELECT updates."isLiveValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "isLive"
      ),
      "currentViewerCount" = (
        SELECT updates."viewerCount"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      ),
      "currentTitle" = COALESCE(
        (
          SELECT updates."titleValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "currentTitle"
      ),
      "currentGameName" = COALESCE(
        (
          SELECT updates."gameNameValue"
          FROM updates
          WHERE updates."twitchChannelId" = channels."twitchChannelId"
        ),
        "currentGameName"
      ),
      "currentStreamStartedAt" = (
        SELECT updates."startedAtValue"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      ),
      "lastLiveCheckAt" = (
        SELECT updates."checkedAt"
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
      )
    WHERE "twitchChannelId" IN (SELECT "twitchChannelId" FROM updates)
      -- Helix 查詢期間 cleanup 可能已停用頻道，不可再寫回 isLive=true
      AND "isMonitored" = true
      AND EXISTS (
        SELECT 1
        FROM updates
        WHERE updates."twitchChannelId" = channels."twitchChannelId"
          AND (updates."isLiveValue" IS NOT NULL OR channels."isLive" = true) -- SY：已下播不寫回舊觀眾數
          AND (
            (updates."isLiveValue" IS NOT NULL AND "isLive" IS DISTINCT FROM updates."isLiveValue")
            OR "currentViewerCount" IS DISTINCT FROM updates."viewerCount"::integer
            OR "currentTitle" IS DISTINCT FROM updates."titleValue"::text
            OR "currentGameName" IS DISTINCT FROM updates."gameNameValue"::text
            OR "currentStreamStartedAt" IS DISTINCT FROM updates."startedAtValue"::timestamptz
          )
      )
  `;
}

/**
 * 更新所有頻道的即時直播狀態
 * 頻率：每 1 分鐘由 cron 觸發（優化後執行時間大幅縮短）
 */
export function startUpdateLiveStatusJob(): ScheduledTask {
  return cron.schedule(UPDATE_LIVE_STATUS_CRON, async () => {
    if (CRON_JITTER_MAX_MS > 0) {
      const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
      if (jitterMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
    await updateLiveStatusFn();
  });
}

async function fetchMonitoredCounts(): Promise<{
  scannedCount: number;
  slowChannelCount: number;
}> {
  // 一次 groupBy 同時取得監控總量與慢速輪詢總量（省一次資料庫往返）
  // YR：唯讀查詢在 retry 內層加逾時（同 fetchMonitoredChannelBatch）
  const countRows = await retryDatabaseOperation(() =>
    withTimeout(
      prisma.channel.groupBy({
        by: ["isLive"],
        where: {
          twitchChannelId: { not: "" },
          isMonitored: true,
        },
        _count: { id: true },
      }),
      API_TIMEOUT_MS.LONG,
      "fetchMonitoredCounts timed out"
    )
  );
  return {
    scannedCount: countRows.reduce((sum, row) => sum + row._count.id, 0),
    slowChannelCount: countRows.find((r) => !r.isLive)?._count.id ?? 0,
  };
}

/**
 * 分類本批頻道（WP）：同步執行，channel.update 在 DB 寫入前推播
 * （寫入失敗也照推，與拆分前一致）；寬限期跳過的頻道只計數，
 * 不推播、不設 dirty。計數與 dirty 由呼叫端在下一個 await 前提交。
 * fetchedAtMs 是送出 Helix 請求前的時刻（XP 在線觀察時間戳用它，
 * 不用回應後時間：請求期間程序凍結時，舊資料不可標成新觀察）。
 */
function classifyBatchChannels(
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
      lastObservedLiveAt.set(channel.id, fetchedAtMs);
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
async function invalidateCachesForBatchTransitions(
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
    await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
    // 轉換頻道的詳細頁 BFF 快取（channel: tag）一併清
    for (const update of transitions) {
      await cacheManager.invalidateTag(`channel:${update.channelId}`);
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
async function invalidateFollowedChannelsListIfDirty(state: LiveStatusRunState): Promise<void> {
  if (!state.followedChannelsListDirty) {
    return;
  }
  state.followedChannelsListDirty = false;
  try {
    await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
  } catch (error) {
    logger.warn("Jobs", "失效追蹤頻道列表快取失敗", error);
  }
}

/**
 * 推播開/關台（WP）：只有 DB 寫入成功的頻道才推；防抖結果在此刻
 * 才算（不可在分類階段預先算好）。同步執行，自己讀 Date.now()。
 */
function broadcastLiveTransitions(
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
async function processLiveStatusBatch(
  batch: MonitoredChannelRow[],
  twurpleHelixService: {
    getStreamsByUserIdsStrict: (userIds: string[]) => Promise<HelixStreamSnapshot[]>;
  },
  config: LiveStatusRunConfig,
  state: LiveStatusRunState,
  cursorId: string | undefined
): Promise<void> {
  const twitchIds = batch.map((c) => c.twitchChannelId);
  try {
    // XP：觀察時間戳取請求前時刻，請求期間凍結不可把舊資料標成新觀察
    const fetchedAtMs = Date.now();
    const streams = await twurpleHelixService.getStreamsByUserIdsStrict(twitchIds);
    const streamMap = new Map(streams.map((stream) => [stream.userId, stream]));

    const classified = classifyBatchChannels(batch, streamMap, fetchedAtMs);
    state.liveCount += classified.liveCount;
    state.offlineCount += classified.offlineCount;
    if (classified.followedChannelsListDirty) {
      state.followedChannelsListDirty = true;
    }
    const { changedUpdates, liveUpdates, changedTwitchIds } = classified;

    const { candidates: checkUpdateCandidates, budgetUsed } = selectCheckUpdateCandidates(
      batch,
      config.now,
      config.adaptiveSlowPollGroups,
      config.slowPollIndex,
      state.checkUpdateBudget
    );
    state.checkUpdateBudget = Math.max(0, state.checkUpdateBudget - budgetUsed);

    // 只有 DB 寫入成功的頻道才推播 stream.online/offline。
    let succeededTwitchIds = new Set<string>();
    if (changedUpdates.length === 0 && liveUpdates.length === 0) {
      await updateChannelsCheckTimeOnly(checkUpdateCandidates, config.now, batch.length);
    } else {
      const result = await updateChannelsWithChanges(
        changedUpdates,
        liveUpdates,
        checkUpdateCandidates,
        changedTwitchIds,
        config.now
      );
      state.updateSuccessCount += result.successCount;
      state.updateFailCount += result.failCount;
      state.memorySkippedCount += result.memorySkippedCount;
      if (result.lastError !== undefined) {
        state.lastError = result.lastError;
      }
      state.totalChangedUpdates += changedUpdates.length;
      succeededTwitchIds = result.succeededTwitchIds;
    }

    if (await invalidateCachesForBatchTransitions(changedUpdates, succeededTwitchIds)) {
      // 本批（含標題/遊戲）變動已被這次清除涵蓋；後續批次有新變動會再設 dirty。
      state.followedChannelsListDirty = false;
    }

    const broadcast = broadcastLiveTransitions(changedUpdates, succeededTwitchIds);
    state.onlineChanges += broadcast.onlineChanges;
    state.offlineChanges += broadcast.offlineChanges;
  } catch (err) {
    // 查詢失敗：整批跳過，不寫狀態、不推播、不更新 lastLiveCheckAt，
    // 下次執行再查。絕對不能把查不到的頻道當成離線。
    state.skippedBatchCount++;
    state.skippedChannelCount += batch.length;
    state.lastError = err;
    logger.error("Jobs", `批次取得直播狀態失敗（cursor=${cursorId ?? "start"}），整批跳過`, err);
  }
}

function logRunSummary(state: LiveStatusRunState, processedCount: number, startTime: number): void {
  if (state.updateFailCount > 0) {
    logger.warn(
      "Jobs",
      `批次更新完成: 成功 ${state.updateSuccessCount}/${processedCount}, 失敗 ${state.updateFailCount}`
    );
  }

  const duration = Date.now() - startTime;
  const skippedNote =
    state.skippedBatchCount > 0 ? `，${state.skippedBatchCount} 批查詢失敗已跳過` : "";
  if (state.onlineChanges > 0 || state.offlineChanges > 0) {
    logger.info(
      "Jobs",
      `直播狀態更新: ${state.onlineChanges} 個上線, ${state.offlineChanges} 個下線 (${state.liveCount} 直播中, ${state.offlineCount} 離線, DB寫入: ${state.totalChangedUpdates}/${processedCount}${skippedNote}) [${duration}ms]`
    );
  } else {
    logger.debug(
      "Jobs",
      `✅ 直播狀態更新完成: 已檢查 ${processedCount} 個頻道, ${state.liveCount} 直播中, ${state.offlineCount} 離線, DB寫入: ${state.totalChangedUpdates}${skippedNote} [${duration}ms]`
    );
  }
}

export async function updateLiveStatusFn() {
  // 防止重複執行：如果上一次執行還沒完成，跳過此次執行
  if (isRunning) {
    logger.debug("Jobs", "直播狀態更新任務正在執行中，略過此次觸發");
    return;
  }

  isRunning = true;
  const startTime = Date.now();
  logger.debug("Jobs", "🔄 開始執行直播狀態更新任務...");

  // 熔斷略過在 try 外：不記成功也不記失敗（XG：重啟抑制看 startedAt，不受略過影響）
  if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
    logger.warn("Jobs", "直播狀態更新任務暫停中（circuit breaker），跳過本輪");
    isRunning = false;
    return;
  }

  // WV（ERR-2）：state/processedCount 提到 try 外，外層 catch 也能記錄。
  // WZ：state 直接以零值初始化（原 null 只在下方賦值前拋錯時出現，
  // 此時 processedCount 必為 0，catch 計算結果與零值 state 相同），
  // catch 不再需要 null 分支。
  const state: LiveStatusRunState = {
    checkUpdateBudget: MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE,
    followedChannelsListDirty: false,
    updateSuccessCount: 0,
    updateFailCount: 0,
    totalChangedUpdates: 0,
    liveCount: 0,
    offlineCount: 0,
    onlineChanges: 0,
    offlineChanges: 0,
    skippedBatchCount: 0,
    skippedChannelCount: 0,
    memorySkippedCount: 0,
    lastError: undefined,
  };
  let processedCount = 0;
  // YR：看門狗 log 用的目前階段；failedCount 公式共用三處
  // （看門狗/正常結尾/catch），closure 讀當下值。
  let stage = "初始化";
  const computeFailedCount = () =>
    Math.min(processedCount, state.updateFailCount + state.skippedChannelCount);
  // YR 看門狗（熔斷略過路徑不啟動）：只記 failure 讓卡住看得見，
  // 不釋放 isRunning、不呼叫 recordJobFailure（理由見 JOB_STUCK_MS
  // 註解）。succeeded 固定 0——recordJobRun 只有 failed>0 且
  // succeeded=0 才判 failure、health 也只有 failure 才降整體；
  // processedCount 是已排入數不是已完成數，拿它推 succeeded 既
  // 高估又會變 partial。實際進度寫進 log。
  const stuckHandle = setTimeout(() => {
    logger.error(
      "Jobs",
      `直播狀態更新任務疑似卡住（已執行 ${JOB_STUCK_MS}ms，階段：${stage}，` +
        `已排入 ${processedCount} 個頻道、已寫入 ${state.updateSuccessCount} 個），` +
        "不強制釋放以免與舊輪並行寫入；先查 pg_stat_activity／pg_blocking_pids " +
        "是否等鎖（等鎖子批約 84 秒自行放棄），處理後仍不結束再重啟後端"
    );
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: 0,
      failed: computeFailedCount() + 1,
      skipped: state.memorySkippedCount,
      incomplete: true,
      error: Object.assign(new Error("update-live-status job stuck"), { code: "JOB_STUCK" }),
    });
  }, JOB_STUCK_MS);
  try {
    // 守衛要放在第一次 DB 查詢之前。以前 groupBy 已經跑完
    // 才檢查 isConnectionReady，等於 DB 明明通了還跳過本輪；且失敗時
    // 自己重試一次預熱——job 每分鐘跑一次，恢復最多約 1 分鐘，不用等
    // keep-alive 的 5 分鐘。預熱成功也會順便啟動 keep-alive。
    // YR/YZ：warmupConnection 內 ping 與 checkSessionTimeZone 都
    // 已有逾時（YZ 在 prisma.ts 源頭包 5 秒），外層 withTimeout
    // 保留作防禦（共用 warmupPromise、未來 warmup 內部新增 await
    // 未加逾時時整輪不跟著卡）。
    stage = "預熱資料庫連線";
    if (
      !isConnectionReady() &&
      !(await withTimeout(
        warmupConnection(1, 5000),
        API_TIMEOUT_MS.LONG,
        "warmupConnection timed out"
      ))
    ) {
      logger.warn("Jobs", "資料庫連線尚未就緒且預熱失敗，跳過本輪直播狀態更新");
      // WV（ERR-2）：整輪沒跑記 failure，不可停在舊 success。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: 0,
        failed: 1,
        error: Object.assign(new Error("database not ready"), { code: "DB_NOT_READY" }),
      });
      return;
    }

    stage = "讀取監控計數";
    const { scannedCount, slowChannelCount } = await fetchMonitoredCounts();

    if (scannedCount === 0) {
      logger.warn("Jobs", "⚠️ 找不到受監控的頻道（isMonitored=true），請檢查頻道是否正確同步");
      // WV（ERR-2）：空清單記 0/0 success（比照 channel-stats-sync），
      // 否則新部署永遠 partial、也清不掉上一輪 failure。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, { succeeded: 0, failed: 0 });
      return;
    }

    logger.debug("Jobs", `📊 找到 ${scannedCount} 個受監控的頻道需要檢查`);

    // 使用 twurpleHelixService 封裝好的批量查詢，它已處理 ApiClient 生命週期。
    // 注意：必須用 Strict 版——寬容版失敗時回傳空陣列，會把開播中的頻道誤寫成
    // 離線並推播下播，還會讓 stream-status 誤信新鮮快照而結束 session
    const { twurpleHelixService } = await import("../services/twitch-helix.service");

    const batchSize = getApiBatchSize(scannedCount);
    const now = new Date();

    const adaptiveSlowPollGroups = getAdaptiveSlowPollGroups(slowChannelCount);
    slowPollIndex = (slowPollIndex + 1) % adaptiveSlowPollGroups;

    const config: LiveStatusRunConfig = {
      now,
      adaptiveSlowPollGroups,
      slowPollIndex,
    };
    // 整輪累積，結束時最多失效一次 channels_list（批次轉換時另先清一次）
    let cursorId: string | undefined;

    // 分頁串流處理，避免累積全量頻道資料
    while (true) {
      stage = "讀取頻道分頁";
      const fetchedBatch = await fetchMonitoredChannelBatch(cursorId);
      if (fetchedBatch.length === 0) {
        break;
      }

      cursorId = fetchedBatch[fetchedBatch.length - 1]?.id;

      // 從未檢查過（lastLiveCheckAt IS NULL，新追蹤或重新啟用）的頻道
      // 本輪必查；以前要等輪到所屬慢速輪詢群組，5-12 分鐘才會顯示直播中。
      const channels = fetchedBatch.filter(
        (channel) =>
          channel.isLive ||
          !channel.lastLiveCheckAt ||
          getPollGroup(channel.twitchChannelId, adaptiveSlowPollGroups) === slowPollIndex
      );

      if (channels.length === 0) {
        if (fetchedBatch.length < CHANNEL_QUERY_BATCH_SIZE) {
          break;
        }
        continue;
      }

      processedCount += channels.length;

      stage = "處理頻道批次";
      for (let i = 0; i < channels.length; i += batchSize) {
        const batch = channels.slice(i, i + batchSize);
        await processLiveStatusBatch(batch, twurpleHelixService, config, state, cursorId);

        if (i + batchSize < channels.length) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      if (fetchedBatch.length < CHANNEL_QUERY_BATCH_SIZE) {
        break;
      }
    }

    // 以前只在「live 頻道 metadata 變動（含 viewerCount）」時每批清一次，
    // 下播反而不清。改為開播/下播/標題/遊戲變動才清，整輪只清一次。channels_list
    // 沒有 per-channel tag（一個列表含數百頻道，逐頻道打 tag 成本更高），只能清 VIEWER_CHANNELS。
    stage = "清追蹤列表快取";
    await invalidateFollowedChannelsListIfDirty(state);

    if (processedCount === 0) {
      // WV（ERR-2）：慢速輪詢未命中不記錄，否則每分鐘 0/0 success
      // 會掩蓋上一輪 failure（比照不記 circuit success）。
      logger.debug("Jobs", "本輪慢速輪詢未命中任何頻道，略過更新");
      return;
    }

    logRunSummary(state, processedCount, startTime);
    // WV（ERR-2）：succeeded 以 processed 扣掉寫入失敗/整批跳過/
    // 記憶體 break 未寫入者；記憶體跳過算 skipped 降 partial。
    const failedCount = computeFailedCount();
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: Math.max(0, processedCount - failedCount - state.memorySkippedCount),
      failed: failedCount,
      skipped: state.memorySkippedCount,
      error: state.lastError,
    });
    recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
  } catch (error) {
    logger.error("Jobs", "直播狀態更新任務執行失敗", error);
    const failedCount = computeFailedCount();
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: Math.max(0, processedCount - failedCount - state.memorySkippedCount),
      failed: failedCount + 1,
      skipped: state.memorySkippedCount,
      error,
    });
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    // XE：第 1 頁僅遊戲變動設 dirty、第 2 頁查詢失敗時整輪尾清除被
    // 跳過，列表舊到 TTL；失敗路徑在記錄後仍清（先記錄讓 health/
    // 熔斷狀態即時正確，清除失敗只 warn 不掩蓋原錯誤）。
    await invalidateFollowedChannelsListIfDirty(state);
  } finally {
    // YR：清看門狗（所有 return 路徑都經 finally）；確保解鎖
    clearTimeout(stuckHandle);
    isRunning = false;
  }
}
