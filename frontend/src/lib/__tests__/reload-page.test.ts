/**
 * @jest-environment node
 *
 * reloadPage 本體測試：呼叫端都 mock 掉它，逐檔覆蓋基準只有 49。
 * jsdom 的 window.location 不可重新定義，改在 node 環境 stub
 * globalThis.window，只驗 reload 被呼叫。
 */
import { reloadPage } from "../reload-page";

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
