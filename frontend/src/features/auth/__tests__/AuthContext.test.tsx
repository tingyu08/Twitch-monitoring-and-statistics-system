import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { HttpClientError, RequestTimeoutError } from "@/lib/api/httpClient";
import { queryClient } from "@/lib/queryClient";
import userEvent from "@testing-library/user-event";
import {
  AuthProvider,
  resolveViewerId,
  shouldInitializeAuth,
  useAuthSession,
} from "../AuthContext";

// Mock API functions
jest.mock("@/lib/api/auth", () => ({
  captureAuthEpoch: jest.fn(() => 0),
  getMe: jest.fn(),
  isAuthEpochCurrent: jest.fn(() => true),
  logout: jest.fn(),
  isStreamer: (user: { role?: string }) => user?.role === "streamer",
  isViewer: (user: { role?: string }) => user?.role === "viewer",
}));

jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));

jest.mock("@/hooks/useExtensionSync", () => ({
  useExtensionSync: jest.fn(),
}));

const mockCaptureAuthEpoch = require("@/lib/api/auth").captureAuthEpoch as jest.Mock;
const mockGetMe = require("@/lib/api/auth").getMe as jest.Mock;
const mockIsAuthEpochCurrent = require("@/lib/api/auth").isAuthEpochCurrent as jest.Mock;
const mockLogout = require("@/lib/api/auth").logout as jest.Mock;
const mockReloadPage = require("@/lib/reload-page").reloadPage as jest.Mock;
const mockUseExtensionSync = require("@/hooks/useExtensionSync").useExtensionSync as jest.Mock;

// Suppress jsdom "Not implemented: navigation" warnings
const originalConsoleError = console.error;
beforeAll(() => {
  console.error = (...args) => {
    if (args[0]?.toString().includes("Not implemented: navigation")) {
      return;
    }
    originalConsoleError(...args);
  };
});

afterAll(() => {
  console.error = originalConsoleError;
});

function Consumer() {
  const { user, loading, error, authUnknown, authRateLimited, loggingOut, logout, refresh } =
    useAuthSession();
  return (
    <div>
      <span data-testid="loading">{loading ? "true" : "false"}</span>
      <span data-testid="error">{error ?? ""}</span>
      <span data-testid="authUnknown">{authUnknown ? "true" : "false"}</span>
      <span data-testid="authRateLimited">{authRateLimited ? "true" : "false"}</span>
      <span data-testid="user">{user ? user.displayName : ""}</span>
      <span data-testid="loggingOut">{loggingOut ? "true" : "false"}</span>
      <button onClick={logout} data-testid="logout-btn">
        Logout
      </button>
      <button onClick={refresh} data-testid="refresh-btn">
        Refresh
      </button>
    </div>
  );
}

describe("AuthContext / AuthProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks 不清 mockImplementation 與 Once 佇列，逐一 reset 防外洩
    // （如 refresh 進行中測試留下的永不 resolve getMe）
    mockGetMe.mockReset();
    mockLogout.mockReset();
    mockReloadPage.mockReset();
    mockCaptureAuthEpoch.mockReset();
    mockIsAuthEpochCurrent.mockReset();
    mockCaptureAuthEpoch.mockReturnValue(0);
    mockIsAuthEpochCurrent.mockReturnValue(true);
    mockUseExtensionSync.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("在載入期間會先顯示 loading=true", async () => {
    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    expect(screen.getByTestId("loading").textContent).toBe("true");

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
  });

  it("getMe 成功時會設定 user 並結束 loading", async () => {
    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });

    expect(screen.getByTestId("user").textContent).toBe("Test User");
    expect(screen.getByTestId("error").textContent).toBe("");
  });

  it("getMe 失敗時會設定 error 並清除 user", async () => {
    mockGetMe.mockRejectedValueOnce(new Error("network error"));

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });

    expect(screen.getByTestId("user").textContent).toBe("");
    expect(screen.getByTestId("error").textContent).toContain("network error");
  });

  // 5xx 退避重試後成功；401 與 Logging out 不重試
  it("getMe 5xx 時退避重試，成功後設定 user", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockResolvedValueOnce({
          viewerId: "v1",
          twitchUserId: "t1",
          displayName: "Retry User",
          role: "viewer",
        });
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("user").textContent).toBe("Retry User");
      expect(screen.getByTestId("loading").textContent).toBe("false");
    } finally {
      jest.useRealTimers();
    }
  });

  // 5xx 重試耗盡後排背景重抓（15 秒），成功後 user 恢復；
  // fetchUser 改 useCallback + ref 遞迴後此路徑要有測試守住。
  it("getMe 持續 5xx 重試耗盡後，背景重抓成功設定 user", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockResolvedValueOnce({
          viewerId: "v1",
          twitchUserId: "t1",
          displayName: "Background Retry User",
          role: "viewer",
        });
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      // 退避 1s+2s+4s 共 4 次嘗試後進 authUnknown 背景重抓排程
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
      expect(screen.getByTestId("user").textContent).toBe("");
      // 重試上限若改成 4，此刻仍在迴圈內 loading；背景排程下限 15 秒
      // 未到前不得再打（第 5 次呼叫必須是背景重抓、不是迴圈內重試）
      expect(screen.getByTestId("loading").textContent).toBe("false");
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(14999);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("user").textContent).toBe("Background Retry User");
      expect(screen.getByTestId("loading").textContent).toBe("false");
    } finally {
      jest.useRealTimers();
    }
  });

  // 背景重抓計時器單鏈化——排程後卸載，推進計時器不再打 getMe
  it("卸載後取消已排程的背景重抓", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValue(new HttpClientError("server error", 503));
      const { unmount } = render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  // getMeWithRetry 進行中卸載，catch 不得再排背景重抓
  it("重試進行中卸載後不再排背景重抓", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValue(new HttpClientError("server error", 503));
      const { unmount } = render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  // 逾時改帶 code 的 RequestTimeoutError 後仍是暫時錯誤，
  // 重試而非當登出（改成 HttpClientError 408 會被踢回首頁）
  it("getMe 逾時時退避重試，成功後設定 user", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValueOnce(new RequestTimeoutError()).mockResolvedValueOnce({
        viewerId: "v1",
        twitchUserId: "t1",
        displayName: "Timeout Retry User",
        role: "viewer",
      });
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("user").textContent).toBe("Timeout Retry User");
    } finally {
      jest.useRealTimers();
    }
  });

  it("getMe 401 時不重試", async () => {
    mockGetMe.mockRejectedValueOnce(new HttpClientError("unauthorized", 401));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
  });

  // 只有 message 文案、無 code 的逾時錯誤不重試
  it("getMe 只有訊息文案的逾時錯誤時不重試", async () => {
    mockGetMe.mockRejectedValueOnce(new Error("Request timed out after 15000ms"));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
  });

  it("getMe Logging out 時不重試", async () => {
    mockGetMe.mockRejectedValueOnce(new Error("Logging out"));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("error").textContent).toContain("Logging out");
  });

  it("getMe 在 logout 前開始、logout 後回來時不讓舊 user 復活", async () => {
    let resolveFetch!: (value: unknown) => void;
    mockGetMe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    mockIsAuthEpochCurrent.mockReturnValue(false);
    resolveFetch({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Stale User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
    expect(screen.getByTestId("user").textContent).toBe("");
  });

  it("logout 後開始的 getMe 成功解除登出狀態時允許同頁重新登入", async () => {
    mockCaptureAuthEpoch.mockReturnValueOnce(null).mockReturnValue(1);
    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Relogin User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Relogin User");
    });
  });

  it("logout 成功時會清除 user 並導向首頁", async () => {
    const user = userEvent.setup();
    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });
    mockLogout.mockResolvedValueOnce({ message: "Logged out" });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Test User");
    });

    const logoutBtn = screen.getByTestId("logout-btn");
    await user.click(logoutBtn);

    await waitFor(() => {
      expect(mockLogout).toHaveBeenCalled();
    });

    // Note: window.location.href redirect is tested via E2E tests
    // jsdom doesn't fully support navigation testing
  });

  it("logout 失敗時會記錄錯誤但不影響狀態", async () => {
    const user = userEvent.setup();
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });
    mockLogout.mockRejectedValueOnce(new Error("Logout failed"));

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Test User");
    });

    const logoutBtn = screen.getByTestId("logout-btn");
    await user.click(logoutBtn);

    await waitFor(() => {
      expect(mockLogout).toHaveBeenCalled();
    });

    consoleErrorSpy.mockRestore();
  });

  it("logout 超時時仍會完成流程", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    jest.useFakeTimers();
    mockGetMe.mockResolvedValueOnce({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });
    mockLogout.mockImplementationOnce(
      () =>
        new Promise(() => {
          // never resolves
        })
    );

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Test User");
    });

    await user.click(screen.getByTestId("logout-btn"));
    jest.advanceTimersByTime(3000);

    await waitFor(() => {
      expect(mockLogout).toHaveBeenCalled();
    });

    jest.useRealTimers();
  });

  it("refresh 函數可以重新獲取使用者資料", async () => {
    const user = userEvent.setup();
    mockGetMe
      .mockResolvedValueOnce({
        streamerId: "s1",
        twitchUserId: "t1",
        displayName: "Initial User",
        avatarUrl: "https://example.com/avatar1.png",
        channelUrl: "https://twitch.tv/initial",
        role: "streamer",
      })
      .mockResolvedValueOnce({
        streamerId: "s2",
        twitchUserId: "t2",
        displayName: "Updated User",
        avatarUrl: "https://example.com/avatar2.png",
        channelUrl: "https://twitch.tv/updated",
        role: "streamer",
      });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Initial User");
    });

    const refreshBtn = screen.getByTestId("refresh-btn");
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Updated User");
    });

    expect(mockGetMe).toHaveBeenCalledTimes(2);
  });

  it("useAuthSession 在 AuthProvider 外使用時會拋出錯誤", () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

    function BadConsumer() {
      useAuthSession();
      return null;
    }

    expect(() => {
      render(<BadConsumer />);
    }).toThrow("useAuthSession must be used within an AuthProvider");

    consoleErrorSpy.mockRestore();
  });

  it("getMe 失敗時以非 Error 物件設定錯誤訊息", async () => {
    // Covers the `err instanceof Error ? ... : "Failed to fetch user"` fallback
    mockGetMe.mockRejectedValueOnce("string error - not an Error instance");

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });

    expect(screen.getByTestId("error").textContent).toBe("Failed to fetch user");
  });

  it("isStreamer 和 isViewer 在有 user 時正確計算", async () => {
    mockGetMe.mockResolvedValueOnce({
      viewerId: "v1",
      twitchUserId: "t1",
      displayName: "Viewer User",
      avatarUrl: "https://example.com/avatar.png",
      role: "viewer",
    });

    function RoleConsumer() {
      const { isStreamer, isViewer } = useAuthSession();
      return (
        <div>
          <span data-testid="isStreamer">{isStreamer ? "true" : "false"}</span>
          <span data-testid="isViewer">{isViewer ? "true" : "false"}</span>
        </div>
      );
    }

    render(
      <AuthProvider>
        <RoleConsumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("isStreamer").textContent).toBe("false");
      expect(screen.getByTestId("isViewer").textContent).toBe("true");
    });
  });

  it("refresh 在請求進行中時會直接返回，不重複呼叫 getMe", async () => {
    const user = userEvent.setup();
    let resolveFetch!: (value: unknown) => void;
    mockGetMe.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    const refreshBtn = await screen.findByTestId("refresh-btn");
    await user.click(refreshBtn);
    await user.click(refreshBtn);

    expect(mockGetMe).toHaveBeenCalledTimes(1);

    resolveFetch({
      streamerId: "s1",
      twitchUserId: "t1",
      displayName: "Resolved User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Resolved User");
    });
  });

  it("useExtensionSync receives null when user has no viewerId or streamerId", async () => {
    mockGetMe.mockResolvedValueOnce({
      twitchUserId: "t1",
      displayName: "Unknown Role User",
      avatarUrl: "https://example.com/avatar.png",
      role: "guest",
    });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });

    expect(mockUseExtensionSync).toHaveBeenCalledWith(null);
  });

  it("useExtensionSync receives streamerId fallback for streamer users", async () => {
    mockGetMe.mockResolvedValueOnce({
      streamerId: "streamer-1",
      twitchUserId: "t1",
      displayName: "Streamer User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Streamer User");
    });

    expect(mockUseExtensionSync).toHaveBeenCalledWith("streamer-1");
  });

  it("does not re-fetch on rerender after initialization", async () => {
    mockGetMe.mockResolvedValueOnce({
      streamerId: "streamer-1",
      twitchUserId: "t1",
      displayName: "Stable User",
      avatarUrl: "https://example.com/avatar.png",
      channelUrl: "https://twitch.tv/test",
      role: "streamer",
    });

    const { rerender } = render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Stable User");
    });

    rerender(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    expect(mockGetMe).toHaveBeenCalledTimes(1);
  });

  it("shouldInitializeAuth returns expected booleans", () => {
    expect(shouldInitializeAuth(false, false)).toBe(true);
    expect(shouldInitializeAuth(true, false)).toBe(false);
    expect(shouldInitializeAuth(false, true)).toBe(false);
  });

  // 其他分頁登出寫 logout_pending，本分頁收到 storage
  // 事件要清掉 user（整頁跳首頁 jsdom 不支援導航，只驗 user 清除）
  it("其他分頁登出（storage 事件）時清除本分頁 user (UN)", async () => {
    mockGetMe.mockResolvedValueOnce({
      viewerId: "v1",
      twitchUserId: "t1",
      displayName: "Tab User",
      avatarUrl: "https://example.com/avatar.png",
      role: "viewer",
    });
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "logout_pending", newValue: "true" })
      );
    });
    expect(screen.getByTestId("user").textContent).toBe("");
  });

  it("回前景重驗發現已換帳號時清除舊 user (UN)", async () => {
    mockGetMe
      .mockResolvedValueOnce({
        viewerId: "v1",
        twitchUserId: "t1",
        displayName: "First User",
        avatarUrl: "https://example.com/avatar.png",
        role: "viewer",
      })
      .mockResolvedValueOnce({
        viewerId: "v2",
        twitchUserId: "t2",
        displayName: "Second User",
        avatarUrl: "https://example.com/avatar.png",
        role: "viewer",
      });
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("First User");
    });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("");
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
  });

  it("回前景重驗遇暫時性失敗時保留 user (UN)", async () => {
    mockGetMe
      .mockResolvedValueOnce({
        viewerId: "v1",
        twitchUserId: "t1",
        displayName: "Same User",
        avatarUrl: "https://example.com/avatar.png",
        role: "viewer",
      })
      .mockRejectedValueOnce(new HttpClientError("server error", 503));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Same User");
    });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(mockGetMe).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId("user").textContent).toBe("Same User");
  });

  it("resolveViewerId returns expected values for user variants", () => {
    expect(resolveViewerId(null)).toBeNull();
    // 部分欄位 fixture：resolveViewerId 只讀 viewerId/streamerId/role
    expect(
      // @ts-expect-error 部分 UserInfo fixture
      resolveViewerId({ viewerId: "viewer-1", role: "viewer" })
    ).toBe("viewer-1");
    expect(
      // @ts-expect-error 部分 UserInfo fixture
      resolveViewerId({ streamerId: "streamer-1", role: "streamer" })
    ).toBe("streamer-1");
    expect(
      // @ts-expect-error 非法 role 刻意餵入，驗證回 null
      resolveViewerId({ role: "guest" })
    ).toBeNull();
  });

  // 拆 AuthContext 前補特徵測試，鎖住 429/epoch/
  // 跨分頁重驗的邊界，拆後一字不改仍須綠。
  const makeViewer = (twitchUserId = "t1", displayName = "Tab User") => ({
    viewerId: `v-${twitchUserId}`,
    twitchUserId,
    displayName,
    avatarUrl: "https://example.com/avatar.png",
    role: "viewer",
  });

  it("429 retryAfterMs=10000 時等滿才重試，成功後旗標歸 false (AAM)", async () => {
    jest.useFakeTimers();
    mockGetMe
      .mockRejectedValueOnce(new HttpClientError("rate limited", 429, 10_000))
      .mockResolvedValueOnce(makeViewer("t1", "Rate Limited User"));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(9999);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("user").textContent).toBe("");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("user").textContent).toBe("Rate Limited User");
    expect(screen.getByTestId("authUnknown").textContent).toBe("false");
    expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
  });

  it("429 retryAfterMs=10001 時立即進錯誤 UI 不重試 (AAM)", async () => {
    jest.useFakeTimers();
    mockGetMe.mockRejectedValueOnce(new HttpClientError("rate limited", 429, 10_001));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loading").textContent).toBe("false");
    expect(screen.getByTestId("authUnknown").textContent).toBe("true");
    expect(screen.getByTestId("authRateLimited").textContent).toBe("true");
  });

  it("429 retryAfterMs 過大時背景重抓夾在 120 秒，成功後旗標歸 false (AAM)", async () => {
    jest.useFakeTimers();
    mockGetMe
      .mockRejectedValueOnce(new HttpClientError("rate limited", 429, 900_000))
      .mockResolvedValueOnce(makeViewer("t1", "Recovered User"));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("authUnknown").textContent).toBe("true");
    expect(screen.getByTestId("authRateLimited").textContent).toBe("true");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(119_999);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("user").textContent).toBe("Recovered User");
    expect(screen.getByTestId("authUnknown").textContent).toBe("false");
    expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
  });

  it.each([
    ["TypeError 網路錯誤", new TypeError("Failed to fetch")],
    ["只有 code 的逾時錯誤", Object.assign(new Error("boom"), { code: "REQUEST_TIMEOUT" })],
  ])("getMe %s 時退避重試 (AAM)", async (_label, failure) => {
    jest.useFakeTimers();
    mockGetMe.mockRejectedValueOnce(failure).mockResolvedValueOnce(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("user").textContent).toBe("Tab User");
  });

  it("epoch 在 catch 時已失效的暫時錯誤清 authUnknown 且不排背景重抓 (AAM)", async () => {
    jest.useFakeTimers();
    for (let i = 0; i < 4; i++) {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("server error", 503));
    }
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(7000);
    });
    expect(screen.getByTestId("authUnknown").textContent).toBe("true");
    expect(mockGetMe).toHaveBeenCalledTimes(4);

    // 背景重抓開始前 epoch 已被 logout 失效；重抓再遇暫時錯誤耗盡後
    // 必須清 authUnknown且不再排下一輪背景重抓
    mockIsAuthEpochCurrent.mockReturnValue(false);
    for (let i = 0; i < 4; i++) {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("server error", 503));
    }
    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000 + 7000);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(8);
    expect(screen.getByTestId("authUnknown").textContent).toBe("false");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(120000);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(8);
  });

  it("epoch 開始與成功時都是 null 時不寫入 user (AAM)", async () => {
    mockCaptureAuthEpoch.mockReturnValue(null);
    mockGetMe.mockResolvedValueOnce(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });
    expect(screen.getByTestId("user").textContent).toBe("");
  });

  it("authUnknown 後背景重抓遇 401 時旗標歸 false (AAM)", async () => {
    jest.useFakeTimers();
    for (let i = 0; i < 4; i++) {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("server error", 503));
    }
    mockGetMe.mockRejectedValueOnce(new HttpClientError("unauthorized", 401));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(7000);
    });
    expect(screen.getByTestId("authUnknown").textContent).toBe("true");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(5);
    expect(screen.getByTestId("authUnknown").textContent).toBe("false");
    expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
    expect(screen.getByTestId("error").textContent).toContain("unauthorized");
    expect(screen.getByTestId("user").textContent).toBe("");
  });

  async function renderLoggedInThenFocus(revalidate: () => void) {
    mockGetMe.mockResolvedValueOnce(makeViewer());
    revalidate();
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
  }

  it.each([
    ["401", new HttpClientError("unauthorized", 401)],
    ["403", new HttpClientError("forbidden", 403)],
    ["Logging out", Object.assign(new Error("Logging out"), { code: "LOGGING_OUT" })],
  ])("回前景重驗遇 %s 時清除 user (AAM)", async (_label, failure) => {
    await renderLoggedInThenFocus(() => mockGetMe.mockRejectedValueOnce(failure));
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("");
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
  });

  it("回前景重驗同帳號時保留 user (AAM)", async () => {
    await renderLoggedInThenFocus(() => mockGetMe.mockResolvedValueOnce(makeViewer()));
    await act(async () => {});
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("user").textContent).toBe("Tab User");
  });

  it("回前景重驗遇非暫時且非登出錯誤時保留 user (AAM)", async () => {
    // loggedOut 判斷不等於 !transient：400 這類錯誤不踢人
    await renderLoggedInThenFocus(() =>
      mockGetMe.mockRejectedValueOnce(new HttpClientError("bad request", 400))
    );
    await act(async () => {});
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("user").textContent).toBe("Tab User");
  });

  it("回前景重驗 3 秒去重窗內不重打，滿 3 秒才再打 (AAM)", async () => {
    jest.useFakeTimers();
    mockGetMe.mockResolvedValue(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("user").textContent).toBe("Tab User");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2999);
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(3);
  });

  it("回前景重驗進行中超過 3 秒時第二次 focus 不重打 (AAM)", async () => {
    jest.useFakeTimers();
    let resolveCheck!: (value: unknown) => void;
    mockGetMe.mockResolvedValueOnce(makeViewer()).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        })
    );
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockGetMe).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveCheck(makeViewer());
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("user").textContent).toBe("Tab User");
  });

  it("visibilitychange 在 hidden 時不重驗、visible 時重驗 (AAM)", async () => {
    mockGetMe.mockResolvedValue(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => {});
      expect(mockGetMe).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    }
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(mockGetMe).toHaveBeenCalledTimes(2);
    });
  });

  it("storage 事件 key 或 value 不符時不清除 user (AAM)", async () => {
    mockGetMe.mockResolvedValueOnce(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "true" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "logout_pending", newValue: null }));
    });
    expect(screen.getByTestId("user").textContent).toBe("Tab User");
  });

  it("storage 登出事件在 user 為 null 時不動作、保留既有 error (AAM)", async () => {
    mockGetMe.mockRejectedValueOnce(new HttpClientError("unauthorized", 401));
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("error").textContent).toContain("unauthorized");
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "logout_pending", newValue: "true" })
      );
    });
    expect(screen.getByTestId("error").textContent).toContain("unauthorized");
  });

  it("跨分頁 listener 只註冊一次，卸載後不再觸發 (AAM)", async () => {
    const addSpy = jest.spyOn(window, "addEventListener");
    const removeSpy = jest.spyOn(window, "removeEventListener");
    const docAddSpy = jest.spyOn(document, "addEventListener");
    const docRemoveSpy = jest.spyOn(document, "removeEventListener");
    try {
      mockGetMe.mockResolvedValue(makeViewer());
      const { rerender, unmount } = render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await waitFor(() => {
        expect(screen.getByTestId("user").textContent).toBe("Tab User");
      });
      rerender(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      expect(addSpy.mock.calls.filter(([type]) => type === "storage")).toHaveLength(1);
      expect(addSpy.mock.calls.filter(([type]) => type === "focus")).toHaveLength(1);
      expect(addSpy.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
      expect(docAddSpy.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);

      unmount();
      expect(removeSpy.mock.calls.filter(([type]) => type === "storage")).toHaveLength(1);
      expect(removeSpy.mock.calls.filter(([type]) => type === "focus")).toHaveLength(1);
      expect(removeSpy.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
      expect(docRemoveSpy.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(
        1
      );

      act(() => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(
          new StorageEvent("storage", { key: "logout_pending", newValue: "true" })
        );
        const pageshow = new Event("pageshow");
        Object.defineProperty(pageshow, "persisted", { value: true });
        window.dispatchEvent(pageshow);
      });
      await act(async () => {});
      expect(mockGetMe).toHaveBeenCalledTimes(1);
      expect(mockReloadPage).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      docAddSpy.mockRestore();
      docRemoveSpy.mockRestore();
    }
  });

  it("logout 清除 localStorage/sessionStorage 但保留 logout_pending (AAM)", async () => {
    const user = userEvent.setup();
    localStorage.setItem("foo", "bar");
    sessionStorage.setItem("foo", "bar");
    mockGetMe.mockResolvedValueOnce(makeViewer());
    mockLogout.mockResolvedValueOnce({ message: "Logged out" });
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });
    await user.click(screen.getByTestId("logout-btn"));
    await waitFor(() => {
      expect(mockLogout).toHaveBeenCalled();
    });
    expect(localStorage.getItem("foo")).toBeNull();
    expect(localStorage.getItem("logout_pending")).toBe("true");
    expect(sessionStorage.getItem("foo")).toBeNull();
  });

  // loading 只代表初載。背景重試 pending 期間不得翻 true
  //（否則首頁等整頁載入中卸載內容），error 也不在重試開始先清。
  it("背景重試 pending 期間 loading 維持 false、error 不先清 (ACL)", async () => {
    jest.useFakeTimers();
    try {
      let resolveRetry!: (value: unknown) => void;
      mockGetMe
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveRetry = resolve;
            })
        );
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("loading").textContent).toBe("false");
      expect(screen.getByTestId("error").textContent).toContain("server error");
      await act(async () => {
        resolveRetry(makeViewer());
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
      expect(screen.getByTestId("error").textContent).toBe("");
    } finally {
      jest.useRealTimers();
    }
  });

  // authUnknown 延遲解析時，期間無 auth gate 的 query 可能已用
  // 舊 cookie 抓進前一位使用者的資料；inactive 移除、active invalidate。
  it("authUnknown 延遲解析移除 inactive 快取並 invalidate (ACL)", async () => {
    jest.useFakeTimers();
    const invalidateSpy = jest.spyOn(queryClient, "invalidateQueries");
    try {
      queryClient.setQueryData(["acl-inactive"], { stale: true });
      mockGetMe
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockResolvedValueOnce(makeViewer());
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(queryClient.getQueryData(["acl-inactive"])).toEqual({ stale: true });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15000);
      });
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
      expect(queryClient.getQueryData(["acl-inactive"])).toBeUndefined();
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
      queryClient.clear();
      jest.useRealTimers();
    }
  });

  it("一般初載成功不清快取、不 invalidate (ACL)", async () => {
    const invalidateSpy = jest.spyOn(queryClient, "invalidateQueries");
    try {
      queryClient.setQueryData(["acl-inactive"], { stale: true });
      mockGetMe.mockResolvedValueOnce(makeViewer());
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await waitFor(() => {
        expect(screen.getByTestId("user").textContent).toBe("Tab User");
      });
      expect(queryClient.getQueryData(["acl-inactive"])).toEqual({ stale: true });
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
      queryClient.clear();
    }
  });

  // authUnknown 期間畫面可能續顯舊內容，別分頁登出也要離開
  //（jsdom 不能驗導頁，以 leaveAsLoggedOut 清 error 為觀察點；
  // 一般 401 未登入不動作由測試鎖住）。
  it("authUnknown 期間 storage 登出事件清 error 離開 (ACL)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503))
        .mockRejectedValueOnce(new HttpClientError("server error", 503));
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(screen.getByTestId("error").textContent).toContain("server error");
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", { key: "logout_pending", newValue: "true" })
        );
        const pageshow = new Event("pageshow");
        Object.defineProperty(pageshow, "persisted", { value: true });
        window.dispatchEvent(pageshow);
      });
      expect(screen.getByTestId("error").textContent).toBe("");
    } finally {
      jest.useRealTimers();
    }
  });

  // epoch 失效不只 catch 路徑要清 authUnknown，成功路徑
  // 同理。背景重抓進行中 epoch 被 logout 失效（如限流時首頁登入鈕
  // 仍可見、prepareLoginRedirect 補撤銷失敗未導頁）時，成功結果被
  // 丟棄且計時器已於 fetch 開頭清除、成功路徑又不排程，authUnknown
  // 殘留即破壞「authUnknown 必有進行中 fetch 或計時器」不變量：
  // 畫面顯示重試中卻永遠不重試（refresh 無正式呼叫端）。
  it("epoch 在成功時已失效清 authUnknown、不寫入 user 且不排背景重抓 (ACZ)", async () => {
    jest.useFakeTimers();
    try {
      for (let i = 0; i < 4; i++) {
        mockGetMe.mockRejectedValueOnce(new HttpClientError("server error", 503));
      }
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7000);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(mockGetMe).toHaveBeenCalledTimes(4);

      mockIsAuthEpochCurrent.mockReturnValue(false);
      mockGetMe.mockResolvedValueOnce(makeViewer());
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("user").textContent).toBe("");
      expect(screen.getByTestId("authUnknown").textContent).toBe("false");
      expect(screen.getByTestId("error").textContent).toBe("");
      expect(screen.getByTestId("loading").textContent).toBe("false");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
    } finally {
      jest.useRealTimers();
    }
  });

  // epoch 失效的 catch 路徑只清 authUnknown，429 設的
  // authRateLimited 殘留；兩旗標成對出現（首頁以 authUnknown &&
  // !authRateLimited 決定藏登入鈕），失效時一併清避免矛盾組合。
  it("epoch 在 catch 時已失效一併清 authRateLimited (ACZ)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("rate limited", 429, 900_000));
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("true");

      mockIsAuthEpochCurrent.mockReturnValue(false);
      for (let i = 0; i < 4; i++) {
        mockGetMe.mockRejectedValueOnce(new HttpClientError("server error", 503));
      }
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000 + 7000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("authUnknown").textContent).toBe("false");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
      expect(screen.getByTestId("error").textContent).toBe("");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(5);
    } finally {
      jest.useRealTimers();
    }
  });

  // 429 起始（authUnknown+authRateLimited 同真）背景重抓成功
  // 但 epoch 已失效，三旗標一併清、不寫入 user、不排程。
  it("429 後 epoch 在成功時已失效三旗標全清 (ACZ)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("rate limited", 429, 900_000));
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("true");

      mockIsAuthEpochCurrent.mockReturnValue(false);
      mockGetMe.mockResolvedValueOnce(makeViewer());
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("user").textContent).toBe("");
      expect(screen.getByTestId("authUnknown").textContent).toBe("false");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
      expect(screen.getByTestId("error").textContent).toBe("");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120000);
      });
      expect(mockGetMe).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  // logout() 原只清 user/error，authUnknown/authRateLimited 殘留
  // 到整頁跳轉為止（apiLogout 最長等 6 秒 timeout race），期間各頁
  // 顯示「重試中」文案、背景重抓計時器也可能在登出途中觸發再打
  // getMe（logout_pending 補登出）。登出開始即清兩旗標+停計時器，
  // 並以 loggingOut 標示登出進行中供首頁/按鈕呈現。
  it("logout 開始即清 authUnknown/authRateLimited、停重抓計時器並標 loggingOut (ADD)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("rate limited", 429, 900_000));
      let resolveLogout: (v: { message: string }) => void = () => {};
      mockLogout.mockImplementationOnce(
        () =>
          new Promise<{ message: string }>((resolve) => {
            resolveLogout = resolve;
          })
      );
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("authUnknown").textContent).toBe("true");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("true");
      expect(screen.getByTestId("loggingOut").textContent).toBe("false");

      await act(async () => {
        screen.getByTestId("logout-btn").click();
      });
      // apiLogout 尚未回來，旗標已清、loggingOut 已標
      expect(screen.getByTestId("authUnknown").textContent).toBe("false");
      expect(screen.getByTestId("authRateLimited").textContent).toBe("false");
      expect(screen.getByTestId("error").textContent).toBe("");
      expect(screen.getByTestId("loggingOut").textContent).toBe("true");
      expect(mockLogout).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveLogout({ message: "Logged out" });
        await jest.advanceTimersByTimeAsync(120000);
      });
      // 重抓計時器已停，登出後不再打 getMe
      expect(mockGetMe).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // 登出按鈕在多數頁面隨 user 清空即卸載，重複點擊多半打不到
  // （React 在下一個點擊事件前 commit）；守衛屬防禦性，擋 consent/
  // settings/DashboardHeader 等入口在 commit 前重入 logout() 重複
  // 送 logout POST 與整頁跳轉。放 AuthContext 單一入口，進行中
  // 重入直接忽略；跳轉被中止時約 10 秒後復位可再登出。
  it("logout 進行中重複呼叫只送一次 apiLogout (ADD)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockResolvedValueOnce(makeViewer());
      let resolveLogout: (v: { message: string }) => void = () => {};
      mockLogout.mockImplementationOnce(
        () =>
          new Promise<{ message: string }>((resolve) => {
            resolveLogout = resolve;
          })
      );
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("user").textContent).not.toBe("");

      await act(async () => {
        screen.getByTestId("logout-btn").click();
        screen.getByTestId("logout-btn").click();
        screen.getByTestId("logout-btn").click();
      });
      expect(mockLogout).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("loggingOut").textContent).toBe("true");

      await act(async () => {
        resolveLogout({ message: "Logged out" });
        await jest.advanceTimersByTimeAsync(0);
      });
      // 跳轉未發生（jsdom 不導頁）約 10 秒後復位，loggingOut 回 false
      expect(screen.getByTestId("loggingOut").textContent).toBe("true");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10000);
      });
      expect(screen.getByTestId("loggingOut").textContent).toBe("false");
    } finally {
      jest.useRealTimers();
    }
  });

  // bfcache 還原（pageshow persisted）整頁重載。凍結期間別分頁
  // 登出/換帳號的 storage 事件未達、authUnknown 時 revalidate 直接
  // 返回、登出進行中離開再返回 gate 續擋且 logout() 續跑 replace
  // 競態，局部復位都收不乾淨；無條件 reload 由新文件 getMe 判定
  // （logout_pending 補撤銷）。非 persisted（初載）不動。
  it("pageshow persisted 整頁重載、非 persisted 不動 (ADH)", async () => {
    mockGetMe.mockResolvedValueOnce(makeViewer());
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("user").textContent).toBe("Tab User");
    });
    const dispatchPageshow = (persisted: boolean) => {
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: persisted });
      act(() => {
        window.dispatchEvent(event);
      });
    };
    dispatchPageshow(false);
    expect(mockReloadPage).not.toHaveBeenCalled();
    dispatchPageshow(true);
    expect(mockReloadPage).toHaveBeenCalledTimes(1);
  });

  // loggingOut 中（user 已清、authUnknown 已清）persisted 還原
  // 也要 reload，防日後改成條件式判斷漏掉登出進行中離開再返回。
  it("loggingOut 中 pageshow persisted 仍整頁重載 (ADH)", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockResolvedValueOnce(makeViewer());
      mockLogout.mockImplementationOnce(() => new Promise<{ message: string }>(() => {}));
      render(
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        screen.getByTestId("logout-btn").click();
      });
      expect(screen.getByTestId("loggingOut").textContent).toBe("true");
      expect(screen.getByTestId("user").textContent).toBe("");
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: true });
      act(() => {
        window.dispatchEvent(event);
      });
      expect(mockReloadPage).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
