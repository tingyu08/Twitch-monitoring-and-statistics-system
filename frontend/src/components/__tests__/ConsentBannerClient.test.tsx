import type { ReactElement } from "react";
import { render } from "@testing-library/react";

// 第 6 輪審查 ABQ：ConsentBanner 是 fixed overlay 且本元件在
// NextIntlClientProvider 之外，dynamic loading 明寫 () => null
// （in-flow fallback 會假佔位、useTranslations 會拋錯）。chunk
// 未到時不得渲染任何佔位；loading 存在本身由 eslint 守門鎖。
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => (options?.loading ? (options.loading() as ReactElement) : null);
  return PendingDynamic;
});

import { ConsentBannerClient } from "../ConsentBannerClient";

describe("ConsentBannerClient（ABQ）", () => {
  it("chunk 未到時不渲染佔位", () => {
    const { container } = render(<ConsentBannerClient />);
    expect(container).toBeEmptyDOMElement();
  });
});
