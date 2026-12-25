import type { ReactElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，鎖
// FootprintDashboard fallback：theme-card + min-h-[500px]（對齊容器
// min-h）+ common.loading 文案（原硬編英文）；拿掉 loading 即紅。
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => (options?.loading ? (options.loading() as ReactElement) : null);
  return PendingDynamic;
});

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ channelId: "c1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({
    user: { role: "viewer", viewerId: "v1" },
    loading: false,
    authUnknown: false,
  }),
}));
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
});
