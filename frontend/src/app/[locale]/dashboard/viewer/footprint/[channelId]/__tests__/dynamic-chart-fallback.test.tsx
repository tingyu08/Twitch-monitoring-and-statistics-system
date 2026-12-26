import type { ReactElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，鎖
// FootprintDashboard fallback：theme-card + min-h-[500px]（對齊容器
// min-h）+ common.loading 文案（原硬編英文）；拿掉 loading 即紅。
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

// ACF：t/user 身分須穩定（真實 next-intl translator 與 AuthContext
// user state 皆穩定）；mock 每 render 回新物件會讓頁面 effect
// （deps 含 user/t）無限重抓、dashboard 反覆卸載重掛，錯誤卡
// 移到 boundary 外多一次 setState 後時序翻車進 error 分支。
jest.mock("next-intl", () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
jest.mock("next/navigation", () => ({
  useParams: () => ({ channelId: "c1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/features/auth/AuthContext", () => {
  const session = {
    user: { role: "viewer", viewerId: "v1" },
    loading: false,
    authUnknown: false,
  };
  return { useAuthSession: () => session };
});
jest.mock("@/lib/api/lifetime-stats", () => ({
  getLifetimeStats: jest.fn(async () => ({
    channelDisplayName: "Channel",
    channelName: "channel",
  })),
}));
jest.mock("@/lib/api/dashboard-layout", () => ({
  getDashboardLayout: jest.fn(async () => null),
}));
jest.mock("@/lib/api/auth", () => ({
  isViewer: () => true,
}));

import ViewerFootprintPage from "../page";

describe("ABQ dynamic chart fallback（footprint 頁）", () => {
  it("fallback theme-card min-h-[500px] 且文案走 i18n", async () => {
    const { container } = render(<ViewerFootprintPage />);
    // 頁面自身 loading 也是 common.loading，改等 fallback 元素出現
    await waitFor(() => expect(container.querySelector(".min-h-\\[500px\\]")).not.toBeNull());
    const fallback = container.querySelector(".min-h-\\[500px\\]");
    expect(screen.getByText("common.loading")).toBeInTheDocument();
    expect(fallback).toHaveClass("theme-card");
    expect(fallback).toHaveClass("min-h-[500px]");
  });

  // ABX：chunk 失敗時錯誤卡同 fallback 外觀，頁首保留
  it("chunk 失敗時顯示 theme-card min-h-[500px] 錯誤卡、頁首保留", async () => {
    mockChunkFails = true;
    render(<ViewerFootprintPage />);
    const card = await screen.findByRole("alert");
    expect(card).toHaveClass("theme-card");
    expect(card).toHaveClass("min-h-[500px]");
    expect(screen.getByText("footprint.title")).toBeInTheDocument();
  });
});
