import { logger } from "./logger";

/**
 * 第 6 輪審查 DJ N2：Redis/DB 故障期間，每個請求/連線都會走到同一個 catch，
 * 逐筆帶 stack 的 WARN 會洗版。這裡把「同類」錯誤節流成每個時間窗只記一筆，
 * 下次記錄時附上期間被抑制的次數。每個呼叫點各建一個實例（一個實例 = 一類）。
 */
const DEFAULT_THROTTLE_MS = 60_000;

export type ThrottledWarn = (error: unknown) => void;

export function createThrottledWarn(
  category: string,
  message: string,
  intervalMs: number = DEFAULT_THROTTLE_MS,
  now: () => number = Date.now
): ThrottledWarn {
  let lastLoggedAt: number | null = null;
  let suppressed = 0;

  return (error: unknown) => {
    const current = now();
    if (lastLoggedAt !== null && current - lastLoggedAt < intervalMs) {
      suppressed += 1;
      return;
    }
    const suffix = suppressed > 0 ? ` (suppressed ${suppressed} similar warnings)` : "";
    lastLoggedAt = current;
    suppressed = 0;
    logger.warn(category, `${message}${suffix}`, error);
  };
}
