import type { ScheduledTask } from "node-cron";
import { logger } from "./logger";

/**
 * 第 6 輪審查 XJ：node-cron v4 的 ScheduledTask.stop()/destroy() 型別為
 * void | Promise<void>（函式型任務回 undefined、背景任務回 Promise），
 * 直接丟棄回傳值會被 no-floating-promises 標記，Promise 版 reject 時也
 * 只剩 unhandledRejection log。stop()/stopAllJobs() 是同步優雅關機路徑、
 * 不等待執行中的那一輪，故不改簽名為 async，統一在此 void + catch log。
 * stop 與 destroy 仍同步依序呼叫（Promise.all 陣列求值順序），行為不變。
 */
export function stopCronTask(task: ScheduledTask | null | undefined): void {
  if (!task) return;
  void Promise.all([task.stop(), task.destroy?.()]).catch((error) =>
    logger.warn("Jobs", "停止 cron 任務失敗", error)
  );
}
