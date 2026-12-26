/**
 * @jest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

// Mock AuthContext
const mockUseAuthSession = jest.fn();
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => mockUseAuthSession(),
}));
const mockStartLoginRedirect = jest.fn().mockResolvedValue(true);
jest.mock("@/lib/api/auth", () => ({
  startLoginRedirect: () => mockStartLoginRedirect(),
}));

// Mock next/navigation
const mockPush = jest.fn();
const mockGet = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
  }),
  useSearchParams: () => ({
    get: mockGet,
  }),
  usePathname: () => "/en",
  useParams: () => ({ locale: "en" }),
}));

// 在測試前需要 import，這樣 mock 才會生效
import LandingPage from "../[locale]/page";

describe("LandingPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGet.mockReturnValue(null); // 預設無錯誤
  });

  describe("未登入狀態", () => {
    beforeEach(() => {
      mockUseAuthSession.mockReturnValue({
        user: null,
        loading: false,
        error: null,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: false,
        isViewer: false,
      });
    });

    it("顯示單一登入按鈕", async () => {
      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "home.loginButton" })).toBeInTheDocument();
      });
    });

    it("顯示正確的標題和說明", async () => {
      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.title")).toBeInTheDocument();
        expect(screen.getByText("home.description")).toBeInTheDocument();
      });
    });
  });

  describe("載入中狀態", () => {
    beforeEach(() => {
      mockUseAuthSession.mockReturnValue({
        user: null,
        loading: true,
        error: null,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: false,
        isViewer: false,
      });
    });

    it("顯示載入中訊息", async () => {
      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("common.loading")).toBeInTheDocument();
      });
    });
  });

  // ACL：authUnknown 背景重試期間 loading 為 false，首頁續顯內容
  //（429 時登入鈕仍可用），不再整頁載入中卸載。
  describe("authUnknown 背景重試狀態", () => {
    it("429 限流時續顯登入按鈕、不顯示載入中 (ACL)", async () => {
      mockUseAuthSession.mockReturnValue({
        user: null,
        loading: false,
        error: "rate limited",
        authUnknown: true,
        authRateLimited: true,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: false,
        isViewer: false,
      });
      render(<LandingPage />);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "home.loginButton" })).toBeInTheDocument();
      });
      expect(screen.queryByText("common.loading")).not.toBeInTheDocument();
    });

    it("非 429 時顯示重試文案、不顯示載入中 (ACL)", async () => {
      mockUseAuthSession.mockReturnValue({
        user: null,
        loading: false,
        error: "server error",
        authUnknown: true,
        authRateLimited: false,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: false,
        isViewer: false,
      });
      render(<LandingPage />);
      await waitFor(() => {
        expect(screen.getByText("common.authUnknownRetry")).toBeInTheDocument();
      });
      expect(screen.queryByText("common.loading")).not.toBeInTheDocument();
    });
  });

  describe("錯誤狀態", () => {
    beforeEach(() => {
      mockUseAuthSession.mockReturnValue({
        user: null,
        loading: false,
        error: null,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: false,
        isViewer: false,
      });
    });

    it("當有 authError 時顯示錯誤訊息", async () => {
      mockGet.mockReturnValue("authorization_failed");

      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.loginFailed")).toBeInTheDocument();
        expect(screen.getByText("home.authErrors.authorizationFailed")).toBeInTheDocument();
      });
    });

    it("顯示 callback exception 與 unknown 錯誤訊息", async () => {
      const { rerender } = render(<LandingPage />);

      mockGet.mockReturnValue("callback_exception");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.callbackException")).toBeInTheDocument();
      });

      // 第 6 輪審查 CN：code 無效/過期時提示重新登入
      mockGet.mockReturnValue("invalid_grant");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.invalidGrant")).toBeInTheDocument();
      });

      // 第 6 輪審查 DB：缺 Twitch client ID 等伺服器設定錯誤要有對應提示
      mockGet.mockReturnValue("server_config");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.serverConfig")).toBeInTheDocument();
      });

      // 第 6 輪審查 DC：token 交換失敗/逾時要提示重新登入，不落入未知錯誤
      mockGet.mockReturnValue("exchange_failed");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.exchangeFailed")).toBeInTheDocument();
      });

      // 第 6 輪審查 ZH：登入途中帳號狀態改變要有專屬提示
      mockGet.mockReturnValue("account_state_changed");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.accountStateChanged")).toBeInTheDocument();
      });

      mockGet.mockReturnValue("something_else");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.unknown")).toBeInTheDocument();
      });
    });
  });

  it("點擊登入時先補撤銷 logout_pending 再導向登入頁 (TG)", async () => {
    mockUseAuthSession.mockReturnValue({
      user: null,
      loading: false,
      error: null,
      logout: jest.fn(),
      refresh: jest.fn(),
      isStreamer: false,
      isViewer: false,
    });

    render(<LandingPage />);

    try {
      fireEvent.click(screen.getByRole("button", { name: "home.loginButton" }));
    } catch {
      // jsdom navigation is not implemented; the click still covers the login path
    }

    await waitFor(() => expect(mockStartLoginRedirect).toHaveBeenCalled());
  });

  describe("已登入狀態", () => {
    beforeEach(() => {
      mockUseAuthSession.mockReturnValue({
        user: {
          streamerId: "s1",
          twitchUserId: "t1",
          displayName: "Test User",
          avatarUrl: "https://example.com/avatar.png",
          channelUrl: "https://twitch.tv/test",
          role: "streamer",
        },
        loading: false,
        error: null,
        logout: jest.fn(),
        refresh: jest.fn(),
        isStreamer: true,
        isViewer: false,
      });
    });

    it("已登入應導向到觀眾儀表板", async () => {
      render(<LandingPage />);

      await waitFor(() => {
        expect(mockPush).toHaveBeenCalledWith("/en/dashboard/viewer");
      });
    });
  });
});
