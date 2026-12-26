import {
  getLastEventSubStreamOfflineAt,
  shouldEmitStreamOnline as shouldEmitSharedStreamOnline,
} from "../utils/stream-transition-tracker";
import {
  CHANNEL_UPDATE_MIN_INTERVAL_MS,
  STREAM_TRANSITION_GRACE_MS,
} from "./update-live-status-config";
import type { MonitoredChannelRow } from "./update-live-status.types";

const channelUpdateLastEmittedAt = new Map<string, number>();
// 重啟抑制看開台時間：server 入口在 listen 前載入本模組，模組載入時間
// 約等於程序啟動時間。startedAt 不晚於此的場次是停機前/期間就已開台，
// 偵測到時只推狀態不通知（notify:false），避免重啟 toast 爆炸。
// 以 startedAt 判定與掃描成功與否、慢速輪詢分組都無關；啟動後才開台的
// 場次即使晚幾輪才掃到也照常通知（年齡上限見 STREAM_ONLINE_STALE_MS）。
// 代價：部署前幾分鐘才開台、慢速輪詢還沒掃到的頻道也會被抑制，
// 符合「不補發」意圖。
export const MODULE_LOADED_AT_MS = Date.now();

// 下播重啟抑制：Helix 沒有下播時間，停機期間已下播、DB 仍 isLive=true
// 的頻道首掃會一次爆下播 toast。判定用逐頻道觀察時間——開台看
// startedAt 年齡、下播看最後在線觀察間隔——觀察是否中斷本來就是逐頻道
// 的事，部分失敗、空清單、單輪超久、時鐘倒退都不需特判；全域
// observation epoch 無正確定義（嚴格零失敗在持續部分失敗下永不成立、
// 寬鬆定義漏掉失敗子集），不可改回全域判定。
// 門檻：開台 30 分鐘（慢速組一圈 5-12 分鐘、組數抖動與寫入失敗重試
// 可達約 22 輪，再加 Helix 收錄延遲；15/20 分鐘會誤殺健康慢速組），
// 下播 15 分鐘（live 頻道每輪必掃，正常間隔 1-2 分鐘；熔斷暫停加
// 觸發前失敗約 9 分鐘不觸發，連兩次才抑制）。兩門檻都以每分鐘 cron
// 為前提，UPDATE_LIVE_STATUS_CRON 調慢時須一併放大，否則慢速組開台
// 會被誤殺。
// 接受的殘餘：長中斷恢復時 30 分鐘內開台者仍補發、15 分鐘內下播者
// 同輪補發、恢復前幾分鐘真下播被抑制（Helix 無下播時間無法分辨）；
// Helix 延遲誤報在線者會更新觀察時間、稍後補 toast，數量少接受；
// 不 broadcast 時前端靠 refetch（前景連線約 60 秒）才更新下播狀態。
// EventSub 真事件走自己路徑，不經此抑制；抑制不 seed 共用防抖。
export const STREAM_ONLINE_STALE_MS = 30 * 60 * 1000;
export const STREAM_OFFLINE_OBSERVATION_GAP_MS = 15 * 60 * 1000;
// 逐頻道最後一次從 Helix 看到在線的時刻。
// 不刪除不 prune，上限為曾在線的監控頻道數（同
// channelUpdateLastEmittedAt 量級）。
const lastObservedLiveAt = new Map<string, number>();

/**
 * 場次是否在模組載入（約程序啟動）之前就已開台。邊界含等號、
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
 * 開台是否屬過期補發——重啟前已開台，或偵測時年齡已超過
 * STREAM_ONLINE_STALE_MS（程序內長中斷期間開台、或寫入失敗/慢速組
 * 延遲過久才偵測到）。邊界嚴格大於：剛好 30 分鐘照常通知。
 * null/Invalid/未來時間不抑制（上游欄位壞掉或時鐘 skew 時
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

export function shouldEmitStreamOnline(
  channelId: string,
  nowMs: number,
  startedAt: Date | null
): boolean {
  // 重啟前已開台或年齡過期的場次不通知，且不 seed 防抖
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
 * 下播是否屬停機/長中斷期間的補發。Helix 無下播時間，以
 * 「最後一次證實在線的時刻」推估：最後在線觀察（lastObservedLiveAt）
 * 與前一場開台時間（previousStartedAt，EventSub 寫入、Helix 從未
 * 看到時是唯一證據）取較新者，距今超過
 * STREAM_OFFLINE_OBSERVATION_GAP_MS 才抑制（邊界嚴格大於）。
 * 例外：從未觀察到在線且前一場在載入前開台，一律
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

/** 測試隔離用（比照 resetJobStatusForTests 等前例） */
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

export function shouldEmitChannelUpdate(channelId: string, force: boolean, nowMs: number): boolean {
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

/** 記錄 Helix 證實在線時刻（擁有者自持 Map，classify 同步委派） */
export function recordObservedLive(channelId: string, fetchedAtMs: number): void {
  lastObservedLiveAt.set(channelId, fetchedAtMs);
}
