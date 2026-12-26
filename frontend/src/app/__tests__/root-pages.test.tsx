/**
 * 根路由與 catch-all 頁本體測試：兩檔各一行邏輯、逐檔覆蓋基準
 * 原為 0。redirect/notFound 在 Next 會 throw 控制流例外，mock 成
 * 丟哨兵錯誤斷言導向目標。
 */
import { notFound, redirect } from "next/navigation";

import CatchAllPage from "../[locale]/[...rest]/page";
import RootPage from "../page";

jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

describe("root pages", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("RootPage 導向預設語言", () => {
    expect(() => RootPage()).toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith("/zh-TW");
  });

  it("CatchAllPage 進在地化 not-found", () => {
    expect(() => CatchAllPage()).toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });
});
