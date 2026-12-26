/**
 * 背景服務初始化狀態（第 6 輪審查 BQ）。
 *
 * server.ts 在 listen 之後延遲初始化 Twitch、EventSub 等背景
 * 服務；以前失敗只寫 log，/api/health 仍回 healthy，監控看不到。這裡以
 * 模組層狀態記錄各元件初始化結果，health 端點只公開 degraded 布林值，
 * 不洩漏元件名稱或錯誤細節（細節在 log 裡）。
 */

// 第 6 輪審查 DJ N1："tokenManagement" 已移除（該啟動步驟是死碼）。
// AEP #54：cronJobs = 多實例宣告時 cron 被拒絕啟動，health 須 degraded 可見。
export type StartupComponent = "backgroundInit" | "twitch" | "eventsub" | "cronJobs";

const failedComponents = new Set<StartupComponent>();

export function markStartupSuccess(component: StartupComponent): void {
  failedComponents.delete(component);
}

export function markStartupFailure(component: StartupComponent): void {
  failedComponents.add(component);
}

/** 任一背景元件初始化失敗即為 degraded。 */
export function isStartupDegraded(): boolean {
  return failedComponents.size > 0;
}

/** 僅供內部診斷/測試使用；不要直接回給未授權的呼叫者。 */
export function getFailedStartupComponents(): StartupComponent[] {
  return [...failedComponents];
}

export function resetStartupStateForTests(): void {
  failedComponents.clear();
}
