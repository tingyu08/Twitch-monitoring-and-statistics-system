/**
 * watch-time 重算待辦喚醒註冊表。
 *
 * 場次結束/重開路徑（stream-session.service 的呼叫端）把待辦寫進
 * DB 表後，需要喚醒記憶體佇列補撈，否則全站安靜時待辦等下一則
 * 留言或重啟才修正。佇列實例封在 viewer-message.repository
 * facade 內，結束路徑直接 import facade 會形成低階模組反向依賴
 * 聊天寫入整條鏈（lookup/buffer/notifier），故比照
 * summary-refresh-queue 的 handler 註冊模式：repository 建構時
 * 註冊喚醒函式，呼叫端只 import 本檔。
 *
 * 未註冊時不 throw：待辦已落 DB，下一次 flush 補撈或重啟 resume
 * 仍會處理，只是延後；log 一次讓接線遺漏可見。
 */

import { logger } from "../utils/logger";

let wakeup: (() => void) | null = null;
let warnedUnregistered = false;

/** 由 ViewerMessageRepository 建構時註冊；重複註冊以最後一次為準。 */
export function registerWatchTimeRecalcWakeup(next: () => void): void {
  wakeup = next;
  warnedUnregistered = false;
}

/** 喚醒記憶體佇列補撈 DB 待辦（排 debounce timer，見佇列實作）。 */
export function wakePersistedWatchTimeTargets(): void {
  if (!wakeup) {
    if (!warnedUnregistered) {
      warnedUnregistered = true;
      logger.warn(
        "ViewerMessage",
        "watch-time 待辦喚醒未註冊（viewer-message.repository 未載入），待辦留待下次補撈"
      );
    }
    return;
  }
  wakeup();
}
