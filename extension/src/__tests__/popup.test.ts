/**
 * popup 畫面 + 狀態輪詢接線測試。
 *
 * extension 無 jsdom/RTL 依賴（借 frontend 的會本機綠、CI 紅），
 * 故畫面以 renderToStaticMarkup 測 PopupView 各狀態、輪詢以
 * chrome stub + fake timers 測 subscribeStatus。未驗：React
 * 掛載/卸載真的呼叫 subscribe/清理、真 Chrome 載入 popup。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createManifest } from "../../manifest.config";
import { PopupView } from "../App";
import { POPUP_STATUS_POLL_MS, subscribeStatus, type PopupStatus } from "../popup-status";

function render(status: PopupStatus | null | undefined, loading = false): string {
  return renderToStaticMarkup(createElement(PopupView, { status, loading, version: "1.0.0" }));
}

describe("PopupView (AEO)", () => {
  it("shows only the loading state while loading", () => {
    const html = render(null, true);
    expect(html).toContain("載入中...");
    expect(html).not.toContain("連線狀態");
  });

  it("shows connected channel, heartbeat and version when authenticated", () => {
    const html = render({ isAuthenticated: true, currentChannel: "shroud", heartbeatCount: 7 });
    expect(html).toContain("✅ 已連線");
    expect(html).toContain("shroud");
    expect(html).toContain("本輪心跳");
    expect(html).toContain("約每分鐘上傳後重新計算");
    expect(html).not.toContain("本次心跳");
    expect(html).toContain("7 次");
    expect(html).toContain("v1.0.0");
    expect(html).not.toContain("前往登入");
  });

  // 頻道與次數是本機偵測，後端可能收下但不記錄，不可宣稱追蹤中
  it("labels the channel as locally detected and explains unrecorded uploads", () => {
    const base = { isAuthenticated: true, currentChannel: "shroud", heartbeatCount: 2 };
    const recorded = render(base);
    expect(recorded).toContain("目前觀看");
    expect(recorded).not.toContain("追蹤頻道");
    expect(recorded).not.toContain("未記錄");

    // 後端三種停收原因都回 paused：少列一種，該使用者就找不到要開哪個設定
    expect(render({ ...base, notRecordedReason: "paused" })).toContain(
      "上次上傳未記錄：資料收集已暫停、已關閉「每日觀看時數統計」，或尚未同意隱私條款"
    );
    expect(render({ ...base, notRecordedReason: "channel-not-tracked" })).toContain(
      "上次上傳未記錄：系統尚未收錄此頻道"
    );
    // 已停看（頻道顯示無）時不殘留舊原因
    expect(render({ ...base, currentChannel: null, notRecordedReason: "paused" })).not.toContain(
      "未記錄"
    );
  });

  it("shows login hint and no channel when unauthenticated", () => {
    const html = render({ isAuthenticated: false, currentChannel: null, heartbeatCount: 0 });
    expect(html).toContain("❌ 未登入");
    expect(html).toContain("無");
    expect(html).toContain("0 次");
    expect(html).toContain("請先登入儀表板以啟用追蹤功能");
    expect(html).toContain("前往登入");
  });

  it("treats a missing background response as unauthenticated", () => {
    const html = render(undefined);
    expect(html).toContain("❌ 未登入");
    expect(html).toContain("前往登入");
  });

  it("login link origin is covered by the manifest content script matches", () => {
    const html = render(undefined);
    const href = /href="([^"]+)"/.exec(html)?.[1];
    expect(href).toBeTruthy();
    const origin = new URL(href!).origin;
    const manifest = createManifest("https://api.example.com", false) as {
      content_scripts?: { matches?: string[] }[];
    };
    const matches = (manifest.content_scripts ?? []).flatMap((entry) => entry.matches ?? []);
    // 登入頁要被 content script 注入同步 token，網域必須在 matches 內
    expect(matches).toContain(`${origin}/*`);
  });
});

describe("subscribeStatus (AEO)", () => {
  const sendMessage = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    sendMessage.mockReset();
    vi.stubGlobal("chrome", { runtime: { sendMessage } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("queries immediately, polls every interval, and stops after cleanup", () => {
    const responses: PopupStatus[] = [
      { isAuthenticated: true, currentChannel: "shroud", heartbeatCount: 1 },
      { isAuthenticated: true, currentChannel: "shroud", heartbeatCount: 2 },
    ];
    sendMessage.mockImplementation(
      (_message: unknown, callback: (response: PopupStatus) => void) => {
        callback(responses.shift()!);
      }
    );
    const received: Array<PopupStatus | undefined> = [];

    const unsubscribe = subscribeStatus((status) => received.push(status));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({ type: "GET_STATUS" }, expect.any(Function));
    expect(received).toEqual([
      { isAuthenticated: true, currentChannel: "shroud", heartbeatCount: 1 },
    ]);

    vi.advanceTimersByTime(POPUP_STATUS_POLL_MS - 1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(received[1]?.heartbeatCount).toBe(2);

    unsubscribe();
    vi.advanceTimersByTime(POPUP_STATUS_POLL_MS * 3);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("passes through an undefined response when background does not answer", () => {
    sendMessage.mockImplementation((_message: unknown, callback: (response: undefined) => void) => {
      callback(undefined);
    });
    const received: Array<PopupStatus | undefined> = [];
    const unsubscribe = subscribeStatus((status) => received.push(status));
    expect(received).toEqual([undefined]);
    unsubscribe();
  });
});
