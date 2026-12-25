import type { ReactElement } from "react";
import { render } from "@testing-library/react";

// 第 6 輪審查 ABQ：ConsentBanner 是 fixed overlay 且本元件在
// NextIntlClientProvider 之外，dynamic loading 明寫 () => null
// （in-flow fallback 會假佔位、useTranslations 會拋錯）。chunk
// 未到時不得渲染任何佔位；loading 存在本身由 eslint 守門鎖。
// ABX：mockChunkFails=true 時模擬 chunk 載入失敗（render throw），
// 驗局部 error boundary 接住、不冒泡整頁。
let mockChunkFails = false;
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => {
    if (mockChunkFails) throw new Error("Loading chunk failed");
    return options?.loading ? (options.loading() as ReactElement) : null;
  };
  return PendingDynamic;
});

beforeEach(() => {
  mockChunkFails = false;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

import { ConsentBannerClient } from "../ConsentBannerClient";

describe("ConsentBannerClient（ABQ）", () => {
  it("chunk 未到時不渲染佔位", () => {
    const { container } = render(<ConsentBannerClient />);
    expect(container).toBeEmptyDOMElement();
  });

  // ABX：chunk 失敗靜默接住（root layout，冒泡會整站掛），不渲染佔位
  it("chunk 失敗時靜默、不冒泡、不渲染佔位", () => {
    mockChunkFails = true;
    const { container } = render(<ConsentBannerClient />);
    expect(container).toBeEmptyDOMElement();
  });
});
