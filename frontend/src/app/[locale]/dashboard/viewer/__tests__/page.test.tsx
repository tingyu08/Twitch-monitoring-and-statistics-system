import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ViewerDashboardPage from "../page";
import { viewerApi } from "@/lib/api/viewer";
import { useAuthSession } from "@/features/auth/AuthContext";
import { resetChannelsRateLimitForTests } from "@/hooks/useViewer";

// Mock next/image to avoid issues with optimized images in test
jest.mock("next/image", () => ({
  __esModule: true,
  default: function MockImage(props: React.ImgHTMLAttributes<HTMLImageElement>) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img alt="" {...props} />;
  },
}));

// Mock next/navigation
const mockPush = jest.fn();
const mockPrefetch = jest.fn();
const mockRouter = { push: mockPush, prefetch: mockPrefetch };
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => "/en/dashboard/viewer",
  useParams: () => ({ locale: "en" }),
}));

// Mock AuthContext
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: jest.fn(),
}));

// Mock API
jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getFollowedChannels: jest.fn(),
  },
}));

// Mock isViewer from auth module
jest.mock("@/lib/api/auth", () => ({
  isViewer: () => true,
  isStreamer: () => false,
}));

// Helper to create a valid mock user
// 同意時間固定在過去：剛同意時空清單會顯示同步中，不是沒有追蹤
const createMockUser = (consentedAt = "2026-01-01T00:00:00.000Z") => ({
  viewerId: "v1",
  twitchUserId: "t1",
  displayName: "Tester",
  avatarUrl: "http://example.com/avatar.jpg",
  role: "viewer" as const,
  consentedAt,
});

describe("ViewerDashboardPage", () => {
  const renderWithQueryClient = (ui: React.ReactElement) => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          // useChannels 自帶一次重試，retryDelay 歸零免撞 findBy 逾時
          retryDelay: 0,
        },
      },
    });
    return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  };
  beforeEach(() => {
    jest.clearAllMocks();
    (viewerApi.getFollowedChannels as jest.Mock).mockResolvedValue([]);
  });

  it("shows loading spinner when user is not authenticated", () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: false,
    });

    const { container } = renderWithQueryClient(<ViewerDashboardPage />);

    // When user is null, loadChannels is not called, so 'loading' state stays true
    const spinner = container.querySelector(".animate-spin");
    expect(spinner).toBeInTheDocument();
  });

  it("authUnknown 且 query 載入中時顯示重試文案而非 spinner (ACL)", () => {
    (viewerApi.getFollowedChannels as jest.Mock).mockImplementation(() => new Promise(() => {}));
    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: false,
      authUnknown: true,
    });

    const { container } = renderWithQueryClient(<ViewerDashboardPage />);

    expect(screen.getByText("common.authUnknownRetry")).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
  });

  it("displays empty message when no channels", async () => {
    // Setup API mock first
    (viewerApi.getFollowedChannels as jest.Mock).mockResolvedValue([]);

    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });

    renderWithQueryClient(<ViewerDashboardPage />);

    await waitFor(
      () => {
        expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
      },
      { timeout: 3000 }
    );
    // 唯一 main 含 h1，DashboardHeader 的 header 在 main 外（banner 地標）
    const main = screen.getByRole("main");
    expect(main).toContainElement(screen.getByRole("heading", { level: 1 }));
    const header = document.querySelector("header");
    expect(header).not.toBeNull();
    expect(main).not.toContainElement(header as HTMLElement);
  });

  it("剛同意時空清單顯示同步中，不說沒有追蹤", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(new Date().toISOString()),
      loading: false,
    });

    renderWithQueryClient(<ViewerDashboardPage />);

    expect(await screen.findByText("viewer.followSyncing")).toBeInTheDocument();
    expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();
  });

  // 無資料首載失敗後輪詢 refetch（真 QueryClient，mock
  // useChannels 測不到清 error 回 pending）：refetch 進行中
  // banner 同節點保留 role=alert、不翻整頁 spinner、空狀態保留
  // loadFailed；再失敗同節點不重掛不重播。拿掉 retained 或
  // spinner 抑制即紅。
  it("首載失敗後 refetch 保留錯誤 banner 同節點不重播 (ACT)", async () => {
    let call = 0;
    let rejectRefetch: ((e: Error) => void) | null = null;
    (viewerApi.getFollowedChannels as jest.Mock).mockImplementation(() => {
      call += 1;
      // 首載含 useChannels 一次重試共兩次失敗；refetch 首試掛起
      if (call <= 2) return Promise.reject(new Error("down"));
      if (call === 3)
        return new Promise((_, reject) => {
          rejectRefetch = reject;
        });
      return Promise.reject(new Error("down"));
    });
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <ViewerDashboardPage />
      </QueryClientProvider>
    );

    const banner = await screen.findByRole("alert");
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();

    // 模擬輪詢 refetch：清 error 回 pending 的那段期間
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ["viewer", "channels"] });
    });
    await waitFor(() => expect(call).toBe(3));
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toBe(banner);
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "viewer.retry" })).toBeInTheDocument();

    await act(async () => {
      rejectRefetch?.(new Error("down"));
    });
    await waitFor(() => expect(call).toBeGreaterThanOrEqual(4));
    expect(screen.getByRole("alert")).toBe(banner);
  });

  // 首載離線 paused（真 QueryClient＋onlineManager）顯示
  // 等待文案而非未追蹤空狀態；恢復連線自動續跑載入成功。
  // 拿掉 waiting 判斷即紅（落回 noFollowedChannels）。
  it("首載離線 paused 顯示等待文案、恢復自動載入 (ADC)", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });
    onlineManager.setOnline(false);
    try {
      renderWithQueryClient(<ViewerDashboardPage />);
      expect(await screen.findByText("viewer.loadWaiting")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("viewer.loadWaiting");
      expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();
      expect(viewerApi.getFollowedChannels).not.toHaveBeenCalled();

      act(() => {
        onlineManager.setOnline(true);
      });
      expect(await screen.findByText("viewer.noFollowedChannels")).toBeInTheDocument();
      expect(screen.queryByText("viewer.loadWaiting")).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  // 有資料背景失敗 status polite 播報；socket setQueryData
  // 清 error 後文字常駐；下一輪同因失敗不重掛。改以 error
  // 判定 notice 即紅（setQueryData 後文字消失）。
  it("背景失敗 status 常駐、setQueryData 清 error 不卸載 (ADC)", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ViewerDashboardPage />
      </QueryClientProvider>
    );
    expect(await screen.findByText("viewer.noFollowedChannels")).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    (viewerApi.getFollowedChannels as jest.Mock).mockRejectedValue(new Error("down"));
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ["viewer", "channels"] });
    });
    const status = screen.getByRole("status");
    await waitFor(() => expect(status).toHaveTextContent("viewer.refreshFailed"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const banner = status.firstElementChild;

    // socket flushMutations 形狀：setQueryData 清 error
    act(() => {
      queryClient.setQueryData(["viewer", "channels"], (prev: unknown) => prev);
    });
    expect(queryClient.getQueryState(["viewer", "channels"])?.error).toBeNull();
    expect(status.firstElementChild).toBe(banner);
    expect(status).toHaveTextContent("viewer.refreshFailed");
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();

    // 下一輪同因失敗：同節點不重掛
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ["viewer", "channels"] });
    });
    await waitFor(() =>
      expect(queryClient.getQueryState(["viewer", "channels"])?.error).not.toBeNull()
    );
    expect(status.firstElementChild).toBe(banner);
  });

  // 有資料後離線，輪詢計時器嘗試 fetch 直接 paused 不
  // 失敗（真 QueryClient＋onlineManager）：離線未及輪詢時無
  // 提示，輪詢嘗試後 status 顯示 refreshWaiting、API 未被
  // 呼叫、空狀態並存；恢復連線自動續跑成功清除。拿掉 stale
  // 判斷即紅（status 維持空）。
  it("有資料離線輪詢 paused 顯示 refreshWaiting、恢復清除 (ADK)", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });
    resetChannelsRateLimitForTests();
    // 通知排程走 queueMicrotask，全假會卡首載 spinner
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick"] });
    try {
      renderWithQueryClient(<ViewerDashboardPage />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
      expect(viewerApi.getFollowedChannels).toHaveBeenCalledTimes(1);

      act(() => {
        onlineManager.setOnline(false);
      });
      // 尚未輪詢嘗試：無提示（已知無提示窗，見 hook 註解）
      expect(screen.getByRole("status")).toBeEmptyDOMElement();

      await act(async () => {
        jest.advanceTimersByTime(21_000);
      });
      expect(screen.getByRole("status")).toHaveTextContent("viewer.refreshWaiting");
      expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
      expect(viewerApi.getFollowedChannels).toHaveBeenCalledTimes(1);

      act(() => {
        onlineManager.setOnline(true);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(viewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    } finally {
      onlineManager.setOnline(true);
      jest.useRealTimers();
    }
  });

  // 離線 paused 顯 refreshWaiting，恢復後該輪失敗定案
  // 由 refreshFailed notice 接手、不並存雙播。
  it("離線 stale 恢復後失敗由 notice 接手 (ADK)", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: createMockUser(),
      loading: false,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ViewerDashboardPage />
      </QueryClientProvider>
    );
    expect(await screen.findByText("viewer.noFollowedChannels")).toBeInTheDocument();

    onlineManager.setOnline(false);
    try {
      act(() => {
        void queryClient.invalidateQueries({ queryKey: ["viewer", "channels"] });
      });
      const status = screen.getByRole("status");
      await waitFor(() => expect(status).toHaveTextContent("viewer.refreshWaiting"));

      (viewerApi.getFollowedChannels as jest.Mock).mockRejectedValue(new Error("down"));
      act(() => {
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(status).toHaveTextContent("viewer.refreshFailed"));
      expect(status).not.toHaveTextContent("viewer.refreshWaiting");
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
