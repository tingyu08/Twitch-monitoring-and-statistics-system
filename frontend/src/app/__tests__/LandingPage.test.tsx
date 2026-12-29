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
const mockReplace = jest.fn();
const mockGet = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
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

  // authUnknown 背景重試期間 loading 為 false，首頁續顯內容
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

      // code 無效/過期時提示重新登入
      mockGet.mockReturnValue("invalid_grant");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.invalidGrant")).toBeInTheDocument();
      });

      // 缺 Twitch client ID 等伺服器設定錯誤要有對應提示
      mockGet.mockReturnValue("server_config");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.serverConfig")).toBeInTheDocument();
      });

      // token 交換失敗/逾時要提示重新登入，不落入未知錯誤
      mockGet.mockReturnValue("exchange_failed");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrors.exchangeFailed")).toBeInTheDocument();
      });

      // 登入途中帳號狀態改變要有專屬提示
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

    it("已登入但錯誤代碼為空字串時照常導向觀眾儀表板", async () => {
      mockGet.mockReturnValue("");
      render(<LandingPage />);

      await waitFor(() => {
        expect(mockPush).toHaveBeenCalledWith("/en/dashboard/viewer");
      });
    });

    // 升級授權交換逾時導回首頁時原登入還在：不可自動導向吞掉錯誤，
    // 要先顯示授權未完成提示，等使用者自行前往儀表板確認
    it("已登入帶 exchange_failed 時顯示授權未完成且不自動導向", async () => {
      mockGet.mockReturnValue("exchange_failed");
      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authorizationIncomplete")).toBeInTheDocument();
        expect(screen.getByText("home.authErrorsLoggedIn.generic")).toBeInTheDocument();
      });
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.queryByText("home.loginFailed")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "home.loginButton" })).not.toBeInTheDocument();
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();
    });

    it("已登入帶錯誤時按鈕以 replace 前往實況主與觀眾儀表板", async () => {
      mockGet.mockReturnValue("exchange_failed");
      render(<LandingPage />);

      fireEvent.click(screen.getByRole("button", { name: "nav.streamerDashboard" }));
      expect(mockReplace).toHaveBeenCalledWith("/en/dashboard/streamer");

      fireEvent.click(screen.getByRole("button", { name: "nav.viewerDashboard" }));
      expect(mockReplace).toHaveBeenCalledWith("/en/dashboard/viewer");
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("已登入取消授權時顯示取消提示而非錯誤", async () => {
      mockGet.mockReturnValue("access_denied");
      render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrorsLoggedIn.cancelled")).toBeInTheDocument();
      });
      expect(screen.getByRole("status")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("已登入帶 server_config 與未知代碼時顯示對應提示", async () => {
      mockGet.mockReturnValue("server_config");
      const { rerender } = render(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrorsLoggedIn.serverConfig")).toBeInTheDocument();
      });

      mockGet.mockReturnValue("something_else");
      rerender(<LandingPage />);

      await waitFor(() => {
        expect(screen.getByText("home.authErrorsLoggedIn.generic")).toBeInTheDocument();
      });
      expect(mockPush).not.toHaveBeenCalled();
    });
  });

  // 交換逾時與登入狀態查詢失敗常同時發生：狀態未知時不可宣稱
  // 登入失敗，改顯示中性的授權未完成文案
  it("登入狀態未知帶錯誤代碼時顯示中性提示", async () => {
    mockGet.mockReturnValue("exchange_failed");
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
      expect(screen.getByText("home.authorizationIncomplete")).toBeInTheDocument();
      expect(screen.getByText("home.authErrorsLoggedIn.unknownState")).toBeInTheDocument();
    });
    expect(screen.queryByText("home.loginFailed")).not.toBeInTheDocument();
    expect(screen.queryByText("home.authErrors.exchangeFailed")).not.toBeInTheDocument();
  });

  // 未登入者帶錯誤參數重新登入時先清掉參數，成功後按上一頁
  // 不可把舊錯誤當成新的授權未完成
  it("未登入帶錯誤代碼按登入時先清掉錯誤參數", async () => {
    mockGet.mockReturnValue("exchange_failed");
    mockUseAuthSession.mockReturnValue({
      user: null,
      loading: false,
      error: null,
      logout: jest.fn(),
      refresh: jest.fn(),
      isStreamer: false,
      isViewer: false,
    });
    const replaceState = jest.spyOn(window.history, "replaceState");
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "home.loginButton" }));

    await waitFor(() => expect(mockStartLoginRedirect).toHaveBeenCalled());
    expect(replaceState).toHaveBeenCalledWith(null, "", window.location.pathname);
    replaceState.mockRestore();
  });
});
