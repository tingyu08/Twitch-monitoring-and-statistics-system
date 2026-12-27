/**
 * Content script 重新注入（自 background/index.ts 拆出，
 * 該檔已達 max-lines 1000 上限；行為不變）。
 */
import type { ContentPingMessage, ContentPingResponse } from "../messages";

/**
 * 以 chrome.tabs.sendMessage ping 探測分頁內是否有「本 runtime」的
 * 存活 content script，不靠 globalThis 標記。舊 orphan（extension 更新/停用
 * 再啟用前注入的）收不到新 runtime 的訊息，ping 必然失敗，所以不會誤擋重新注入；
 * 不再依賴 isolated world 是否隨 extension 重新配發。名稱須與 content script 一致。
 */
export const CONTENT_PING_MESSAGE = "BMAD_CONTENT_PING" satisfies ContentPingMessage["type"];

/**
 * 本 service worker 已成功注入的分頁。注入前先佔位（同步檢查並加入，
 * 擋住 module 載入與 onInstalled 兩次掃描並行時的重複注入），注入失敗就清掉，
 * 下次掃描仍可重試。service worker 重啟後清空，屆時改由 ping 判斷。
 */
const injectedTabs = new Set<number>();

async function hasLiveContentScript(tabId: number): Promise<boolean> {
  try {
    const response: unknown = await chrome.tabs.sendMessage(
      tabId,
      { type: CONTENT_PING_MESSAGE } satisfies ContentPingMessage,
      { frameId: 0 }
    );
    return (
      response !== null &&
      typeof response === "object" &&
      (response as Partial<ContentPingResponse>).alive === true
    );
  } catch {
    // 無接收端（沒有 content script 或只剩 orphan）
    return false;
  }
}

/**
 * Chrome 安裝/更新/重載 extension 時不會自動把 content script
 * 注入「已開啟」的分頁，舊的 content script 失去 runtime 後無聲停止送 heartbeat。
 * 依 manifest content_scripts 的 matches 找出既有分頁並用 scripting API 重新注入
 * （js 路徑取 build 後 manifest 內的實際檔名，不寫死）。呼叫端：
 * onInstalled（install/update）與 service worker 每次載入
 * （skipLoadingTabs，載入中分頁交給 manifest 自動注入，避免重複）。
 * 單一分頁失敗（chrome:// 頁、分頁已關、無權限）只記 log，不影響其他分頁。
 */
export async function reinjectContentScripts(
  options: { skipLoadingTabs?: boolean } = {}
): Promise<void> {
  const entries = chrome.runtime.getManifest().content_scripts ?? [];
  for (const entry of entries) {
    const files = entry.js ?? [];
    if (files.length === 0 || !entry.matches?.length) continue;
    let tabs: chrome.tabs.Tab[];
    try {
      tabs = await chrome.tabs.query({ url: entry.matches });
    } catch (error) {
      console.warn("[Bmad BG] Failed to query tabs for re-injection", error);
      continue;
    }
    for (const tab of tabs) {
      if (tab.id === undefined || tab.discarded) continue;
      // 載入中的分頁交給 manifest 自動注入，避免瀏覽器啟動時重複注入。
      if (options.skipLoadingTabs && tab.status === "loading") continue;
      const tabId = tab.id;
      // ping 有回應代表本 runtime 的實例存活，略過；沒回應才注入。
      if (injectedTabs.has(tabId)) continue;
      if (await hasLiveContentScript(tabId)) continue;
      if (injectedTabs.has(tabId)) continue; // ping 期間另一輪已佔位
      injectedTabs.add(tabId);
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files });
      } catch (error) {
        injectedTabs.delete(tabId);
        console.warn(`[Bmad BG] Failed to re-inject content script into tab ${tabId}`, error);
      }
    }
  }
}
