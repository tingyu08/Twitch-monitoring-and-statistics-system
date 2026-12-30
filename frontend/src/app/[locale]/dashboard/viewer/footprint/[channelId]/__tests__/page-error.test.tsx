import { render, screen } from "@testing-library/react";

// footprint 整頁錯誤播報。claimAlertSlot 用 spy mock（實作
// 比照真槽位設 role）：登入恢復誤播發生在中間 commit，act 跑完
// effect 後 DOM 已無錯誤、只查 queryByRole 會假綠，須斷言 claim
// 未被呼叫。
const mockClaimAlertSlot = jest.fn((el: HTMLElement | null) => {
  el?.setAttribute("role", "alert");
  return () => el?.removeAttribute("role");
});
jest.mock("@/lib/alertSlot", () => ({
  claimAlertSlot: (el: HTMLElement | null) => mockClaimAlertSlot(el),
  claimPriorityAlertSlot: (el: HTMLElement | null) => mockClaimAlertSlot(el),
}));

jest.mock("next/dynamic", () => () => {
  const PendingDynamic = () => null;
  return PendingDynamic;
});
jest.mock("next-intl", () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
const mockReplace = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ channelId: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
}));

let mockSession: {
  user: { role: string; viewerId?: string } | null;
  loading: boolean;
  authUnknown: boolean;
};
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => mockSession,
}));

const mockGetLifetimeStats = jest.fn();
jest.mock("@/lib/api/lifetime-stats", () => ({
  getLifetimeStats: (...args: unknown[]) => mockGetLifetimeStats(...args),
}));
jest.mock("@/lib/api/dashboard-layout", () => ({
  getDashboardLayout: jest.fn(async () => null),
}));
jest.mock("@/lib/api/auth", () => ({
  isViewer: (user: { role?: string }) => user?.role === "viewer",
}));

import ViewerFootprintPage from "../page";

describe("ViewerFootprintPage 整頁錯誤播報 (ACT)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockSession = {
      user: { role: "viewer", viewerId: "v1" },
      loading: false,
      authUnknown: false,
    };
    mockGetLifetimeStats.mockResolvedValue({
      channelDisplayName: "Channel",
      channelName: "channel",
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("fetch 失敗整頁錯誤 p 帶 alert 播報", async () => {
    mockGetLifetimeStats.mockRejectedValue(new Error("down"));
    render(<ViewerFootprintPage />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("common.loadDataFailed");
    expect(mockClaimAlertSlot).toHaveBeenCalled();
  });

  it("非 viewer 的 noData 一併播報", async () => {
    mockSession = { user: { role: "streamer" }, loading: false, authUnknown: false };
    render(<ViewerFootprintPage />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("channel.noData");
  });

  // authUnknown（user null）恢復為 viewer 且 fetch 成功，
  // 全程不得 claim。原寫法 effect 為 !user 清 loading，恢復那
  // 一幀落入錯誤分支 claim 誤播，spy 斷言可抓中間 commit。
  it("登入恢復成功全程不 claim 不誤播", async () => {
    mockSession = { user: null, loading: false, authUnknown: true };
    const { rerender } = render(<ViewerFootprintPage />);
    expect(screen.getByText("common.authUnknownRetry")).toBeInTheDocument();

    mockSession = {
      user: { role: "viewer", viewerId: "v1" },
      loading: false,
      authUnknown: false,
    };
    rerender(<ViewerFootprintPage />);
    expect(await screen.findByText("footprint.title")).toBeInTheDocument();
    expect(mockClaimAlertSlot).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  // 登入過期必須有出路，不可停在沒有連結的畫面
  it("未登入導回首頁且不 claim", () => {
    mockSession = { user: null, loading: false, authUnknown: false };
    render(<ViewerFootprintPage />);
    expect(mockReplace).toHaveBeenCalledWith("/");
    expect(mockClaimAlertSlot).not.toHaveBeenCalled();
  });

  it("登入狀態確認中不導頁", () => {
    mockSession = { user: null, loading: true, authUnknown: false };
    render(<ViewerFootprintPage />);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  // 頻道名沒有空格可斷行，不能從中斷開就會撐寬手機整頁；實際寬度由
  // e2e/viewer-footprint.spec.ts 驗證
  it("麵包屑與副標的頻道名可斷行", async () => {
    render(<ViewerFootprintPage />);
    expect(await screen.findByRole("button", { name: "Channel" })).toHaveClass("wrap-anywhere");
    expect(screen.getByText("footprint.subtitle")).toHaveClass("wrap-anywhere");
  });
});
