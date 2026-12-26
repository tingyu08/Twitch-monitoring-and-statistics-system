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

/**
 * AED（rescore-2 #5）：cron 錯峰抖動共用（原 7 份逐字重複，本批改 6 處；
 * update-live-status 拆分中未改）。分布 [0, maxMs)、maxMs<=0 關閉、
 * 抽到 0 不睡。呼叫端 await 本函式，maxMs=0 時比原 inline 版多讓出
 * 一次 microtask（已逐點核對重入判斷不跨越此點）。
 */
export async function awaitCronJitter(maxMs: number): Promise<void> {
  if (maxMs > 0) {
    const jitterMs = Math.floor(Math.random() * maxMs);
    if (jitterMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, jitterMs));
    }
  }
}
