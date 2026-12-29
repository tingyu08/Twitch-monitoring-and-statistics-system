/**
 * @jest-environment node
 *
 * reloadPage/replacePage 本體測試：呼叫端都 mock 掉它們。
 * jsdom 的 window.location 不可重新定義，改在 node 環境 stub
 * globalThis.window，只驗 reload/replace 被呼叫。
 */
import { reloadPage, replacePage } from "../reload-page";

describe("reloadPage", () => {
  it("呼叫 window.location.reload 一次", () => {
    const reload = jest.fn();
    const original = globalThis.window;
    globalThis.window = { location: { reload } } as unknown as Window & typeof globalThis;
    try {
      reloadPage();
    } finally {
      globalThis.window = original;
    }
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("replacePage", () => {
  it("以傳入網址呼叫 window.location.replace 一次", () => {
    const replace = jest.fn();
    const original = globalThis.window;
    globalThis.window = { location: { replace } } as unknown as Window & typeof globalThis;
    try {
      replacePage("/en/dashboard/viewer?a=1#top");
    } finally {
      globalThis.window = original;
    }
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/en/dashboard/viewer?a=1#top");
  });
});
