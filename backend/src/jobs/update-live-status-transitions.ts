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
// XG：重啟抑制改看開台時間，不再用「第一輪」旗標。server 入口靜態
// 載入 jobs/index 再載入 facade 與本模組（listen 之前求值），故模組載入時間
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

export function shouldEmitStreamOnline(
  channelId: string,
  nowMs: number,
  startedAt: Date | null
): boolean {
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

/** XM/XP：記錄 Helix 證實在線時刻（擁有者自持 Map，classify 同步委派） */
export function recordObservedLive(channelId: string, fetchedAtMs: number): void {
  lastObservedLiveAt.set(channelId, fetchedAtMs);
}
