import { logger } from "./logger";

/**
 * 第 6 輪審查 CF：BullMQ 的 Queue / Worker 是 EventEmitter，沒掛 "error" listener 時
 * 連線錯誤會繞過 logger（Worker 直接 console.error，Redis 斷線時每次重連都印一次而洗版）。
 * 這裡提供節流後的 error handler：同一來源、同一錯誤訊息每個時間窗只記一次，
 * 下次記錄時附上期間被略過的次數。
 */
const DEFAULT_THROTTLE_MS = 60_000;
// 錯誤訊息可能含動態內容（host:port、job id），限制 key 數量避免無界成長
const MAX_TRACKED_KEYS = 100;

type ThrottleState = { lastLoggedAt: number; suppressed: number };

export function createThrottledBullMQErrorHandler(
  scope: string,
  source: "Queue" | "Worker",
  intervalMs: number = DEFAULT_THROTTLE_MS,
  now: () => number = Date.now
): (error: unknown) => void {
  const states = new Map<string, ThrottleState>();

  return (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const current = now();
    const state = states.get(message);

    if (state && current - state.lastLoggedAt < intervalMs) {
      state.suppressed += 1;
      return;
    }

    const suppressed = state?.suppressed ?? 0;
    if (!state && states.size >= MAX_TRACKED_KEYS) {
      states.clear();
    }
    states.set(message, { lastLoggedAt: current, suppressed: 0 });

    const suffix = suppressed > 0 ? ` (suppressed ${suppressed} similar errors)` : "";
    logger.error(scope, `BullMQ ${source} error${suffix}`, error);
  };
}
