import React, { useEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import { AuthProvider, useAuthSession } from "../AuthContext";
import { LoggingOutGate } from "../LoggingOutGate";

jest.mock("@/lib/api/auth", () => ({
  captureAuthEpoch: jest.fn(() => 0),
  getMe: jest.fn(),
  isAuthEpochCurrent: jest.fn(() => true),
  logout: jest.fn(),
  isStreamer: (user: { role?: string }) => user?.role === "streamer",
  isViewer: (user: { role?: string }) => user?.role === "viewer",
}));

jest.mock("@/hooks/useExtensionSync", () => ({
  useExtensionSync: jest.fn(),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const mockGetMe = require("@/lib/api/auth").getMe as jest.Mock;
const mockLogout = require("@/lib/api/auth").logout as jest.Mock;

// jsdom 不支援導頁，抑制 replace("/") 的 not implemented 警告
const originalConsoleError = console.error;
beforeAll(() => {
  console.error = (...args) => {
    if (args[0]?.toString().includes("Not implemented: navigation")) return;
    originalConsoleError(...args);
  };
});
afterAll(() => {
  console.error = originalConsoleError;
});

const mockPushHome = jest.fn();

// 模擬 viewer/settings/consent 等頁：!user 時 effect 先 push("/")，
// 首頁再露出登入鈕。ADD 後登出期間 children 卸載，push 不應觸發。
function PageChild() {
  const { user, loading, logout } = useAuthSession();
  useEffect(() => {
    if (!loading && !user) mockPushHome("/");
  }, [loading, user]);
  return (
    <div>
      <span data-testid="page-user">{user ? user.displayName : ""}</span>
      <button onClick={logout} data-testid="page-logout-btn">
        Logout
      </button>
    </div>
  );
}

describe("LoggingOutGate (ADD)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("登出期間顯示登出中文案、卸載 children 且不觸發各頁 push；復位後重新掛載", async () => {
    jest.useFakeTimers();
    try {
      mockGetMe.mockResolvedValueOnce({
        viewerId: "v1",
        twitchUserId: "t1",
        displayName: "Gate User",
        avatarUrl: "https://example.com/avatar.png",
        role: "viewer",
      });
      let resolveLogout: (v: { message: string }) => void = () => {};
      mockLogout.mockImplementationOnce(
        () =>
          new Promise<{ message: string }>((resolve) => {
            resolveLogout = resolve;
          })
      );
      render(
        <AuthProvider>
          <LoggingOutGate>
            <PageChild />
          </LoggingOutGate>
        </AuthProvider>
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("page-user").textContent).toBe("Gate User");
      expect(mockPushHome).not.toHaveBeenCalled();

      await act(async () => {
        screen.getByTestId("page-logout-btn").click();
      });
      // apiLogout 尚未回來：整頁登出中文案、children 已卸載、未 push
      expect(screen.getByRole("status").textContent).toBe("loggingOut");
      expect(screen.queryByTestId("page-logout-btn")).not.toBeInTheDocument();
      expect(mockPushHome).not.toHaveBeenCalled();

      await act(async () => {
        resolveLogout({ message: "Logged out" });
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("status").textContent).toBe("loggingOut");
      expect(mockPushHome).not.toHaveBeenCalled();

      // 跳轉被中止（jsdom 不導頁）：約 10 秒復位，children 重新掛載，
      // !user 的導頁 effect 此時才觸發（補撤銷/登入路徑恢復）
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10000);
      });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByTestId("page-logout-btn")).toBeInTheDocument();
      expect(mockPushHome).toHaveBeenCalledWith("/");
    } finally {
      jest.useRealTimers();
    }
  });
});
