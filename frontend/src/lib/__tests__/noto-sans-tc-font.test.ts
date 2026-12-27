import { Noto_Sans_TC } from "next/font/google";

import { notoSansTC } from "../noto-sans-tc-font";

// 只 mock next/font/google 的建構函式，模組本體真的載入：
// 選項寫錯（多加 weight、開 preload）會讓字型 CSS 回到首繪
// 關鍵路徑或切片宣告倍增，必須由這支測試擋下。
jest.mock("next/font/google", () => ({
  Noto_Sans_TC: jest.fn(() => ({
    variable: "noto-variable-class",
    className: "noto-class",
  })),
}));

describe("noto-sans-tc-font", () => {
  it("以 variable font、swap 且不 preload 載入並匯出結果", () => {
    expect(Noto_Sans_TC).toHaveBeenCalledTimes(1);
    expect(Noto_Sans_TC).toHaveBeenCalledWith({
      subsets: ["latin"],
      variable: "--font-noto-sans-tc",
      display: "swap",
      preload: false,
    });
    expect(notoSansTC.variable).toBe("noto-variable-class");
  });
});
