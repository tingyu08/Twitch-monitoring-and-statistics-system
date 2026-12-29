import type { HeartbeatSuccessResponse } from "../heartbeat-contract";
import type { NotRecordedReason } from "../messages";
import { recordField } from "./record-fields";

/**
 * popup「目前觀看」顯示判準：session 存在不等於正在追蹤。
 * 關掉所有 Twitch 分頁後心跳停送，舊 session 卻還留著（送出只
 * 歸零次數、保留頻道供恢復觀看時沿用），直接顯示會一直掛著
 * 舊頻道。改以「最後一則計入心跳的新鮮度 + 還有 Twitch 分頁」
 * 判斷，兩者缺一就顯示無。
 */

// 心跳每 30 秒一則。90 秒容忍漏一則（分頁節流、系統忙碌），
// 漏兩則視為停看。與 handleHeartbeat 的間隔判準不同：那邊的
// 預期結束時間已含最後一則的 30 秒，實際約 120 秒才開新段，
// 這裡量的是距最後一則心跳本身，不可混用同一理由。
export const TRACKING_FRESH_MS = 90_000;

export interface TrackingSessionLike {
  channel: string;
  viewerId: string | null;
  lastHeartbeatAt?: number | undefined;
  notRecorded?: NotRecordedReason | undefined;
}

/**
 * 最後心跳是否新鮮。缺值（舊版 storage 沒有此欄位）視為過期，
 * 不用 startTime 推估——更新後重新注入的腳本約 3 秒就送心跳，
 * 還在看的會立刻刷新。用絕對差：時鐘回撥時 now 遠小於
 * lastHeartbeatAt，單向相減會一直算新鮮、舊頻道永遠不消失。
 */
export function isTrackingFresh(lastHeartbeatAt: number | undefined, now: number): boolean {
  return (
    typeof lastHeartbeatAt === "number" &&
    Number.isFinite(lastHeartbeatAt) &&
    Math.abs(now - lastHeartbeatAt) <= TRACKING_FRESH_MS
  );
}

/**
 * 目前可顯示的追蹤頻道，否則 null。
 * viewerId 為 null 的 session 送出時會被丟棄（無法歸屬），
 * 不算正在追蹤；401 過期只清 token、viewerId 保留，不受影響。
 */
export function trackedChannel(
  session: TrackingSessionLike | null,
  now: number,
  hasTwitchTab: boolean
): string | null {
  if (!session || !session.viewerId || !hasTwitchTab) return null;
  return isTrackingFresh(session.lastHeartbeatAt, now) ? session.channel : null;
}

/**
 * 是否還有 Twitch 分頁。host_permissions 已含 www.twitch.tv，
 * 不需新增權限。查詢失敗回 true 退回只看新鮮度——查詢出錯
 * 不該讓正在追蹤的頻道消失，停看最多 90 秒後仍會顯示無。
 * 分頁還開著但暫停/切背景時心跳停送，由新鮮度把關。
 */
export async function hasTwitchTab(): Promise<boolean> {
  try {
    const tabs = await chrome.tabs.query({ url: "https://www.twitch.tv/*" });
    return tabs.length > 0;
  } catch {
    return true;
  }
}

/**
 * 解析目前追蹤頻道。先以新鮮度預檢，過期就不必查分頁；
 * 查分頁的 await 之後重讀 session，期間登出或換頻道以
 * 最新狀態為準，不回傳 await 前的舊頻道。
 */
export async function trackedChannelNow(
  getSession: () => TrackingSessionLike | null
): Promise<string | null> {
  if (!trackedChannel(getSession(), Date.now(), true)) return null;
  const tabOpen = await hasTwitchTab();
  return trackedChannel(getSession(), Date.now(), tabOpen);
}

type UntrackedMessage = Extract<HeartbeatSuccessResponse, { message: string }>["message"];
const UNTRACKED_MESSAGE: UntrackedMessage = "Channel not tracked";

/**
 * 由心跳 200 回應判讀這段觀看是否被記錄。後端對暫停收集與未收錄
 * 頻道也回 200（不需重送），只看狀態碼會把沒記錄當成追蹤中。
 * - 原因字串：收下但未記錄。
 * - null：已接受。
 * - undefined：stale、deduped（後端可能在查頻道前就判定）或形狀
 *   不明，無法說明目前狀態，維持原顯示。
 */
export function notRecordedReason(body: unknown): NotRecordedReason | null | undefined {
  if (recordField(body, "success") !== true) return undefined;
  if (recordField(body, "ignored") === "paused") return "paused";
  if (recordField(body, "message") === UNTRACKED_MESSAGE) return "channel-not-tracked";
  const accepted = ["ignored", "deduped", "message"].every(
    (key) => recordField(body, key) === undefined
  );
  return accepted ? null : undefined;
}

/** storage 讀回的值窄化；舊版沒有此欄位，視為尚未得知。 */
export function parseNotRecordedReason(value: unknown): NotRecordedReason | undefined {
  return value === "paused" || value === "channel-not-tracked" ? value : undefined;
}

/**
 * 把上傳結果記在目前的 session 供 popup 標示。讀完 body 才取目前
 * session 並比對頻道與歸屬：期間可能已切台或換帳號，晚到的結果
 * 不可貼到別人身上。讀 body 或落盤失敗只影響顯示，必須吞掉，往外拋
 * 會被 submitOnce 當成 transient，已成功的區段會被重送。
 */
export async function noteRecordResult(
  response: Response,
  submitted: TrackingSessionLike,
  getSession: () => TrackingSessionLike | null,
  persist: () => Promise<void>
): Promise<void> {
  try {
    const reason = notRecordedReason(await response.json());
    const current = getSession();
    if (
      reason === undefined ||
      !current ||
      current.channel !== submitted.channel ||
      current.viewerId !== submitted.viewerId ||
      (current.notRecorded ?? null) === reason
    ) {
      return;
    }
    current.notRecorded = reason ?? undefined;
    await persist();
  } catch {
    // 維持原顯示，下一次上傳會再更新
  }
}
