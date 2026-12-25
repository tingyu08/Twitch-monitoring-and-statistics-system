import { act, renderHook, waitFor } from "@testing-library/react";

import { logout, resetAuthEpochForTests } from "@/lib/api/auth";
import { httpClient } from "@/lib/api/httpClient";
import { useExtensionSync } from "../useExtensionSync";

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: jest.fn(),
}));

const mockedHttpClient = httpClient as jest.MockedFunction<typeof httpClient>;

describe("useExtensionSync", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAuthEpochForTests();
  });

  it("registers and cleans up the message listener", () => {
    const addEventListenerSpy = jest.spyOn(window, "addEventListener");
    const removeEventListenerSpy = jest.spyOn(window, "removeEventListener");

    const { unmount } = renderHook(() => useExtensionSync(null));

    expect(addEventListenerSpy).toHaveBeenCalledWith("message", expect.any(Function));
    const messageHandler = addEventListenerSpy.mock.calls.find(
      (call) => call[0] === "message"
    )?.[1];

    unmount();

    expect(removeEventListenerSpy).toHaveBeenCalledWith("message", messageHandler);
  });

  it("handles extension message events from window", () => {
    const { result } = renderHook(() => useExtensionSync(null));

    // 真實 content script 用 window.postMessage(msg, window.location.origin)，
    // 事件 source 是 window、origin 是頁面 origin，測試要比照這個形狀。
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: window.location.origin,
          data: { type: "BMAD_EXTENSION_READY" },
        })
      );
    });

    expect(result.current.isInstalled).toBe(true);
    expect(result.current.isConnected).toBe(false);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: window.location.origin,
          data: { type: "BMAD_SYNC_SUCCESS" },
        })
      );
    });

    expect(result.current.isConnected).toBe(true);
  });

  it("ignores events with non-window source and non-allowed origin", () => {
    const { result } = renderHook(() => useExtensionSync(null));

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: null,
          origin: window.location.origin,
          data: { type: "BMAD_EXTENSION_READY" },
        })
      );
    });

    expect(result.current.isInstalled).toBe(false);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: "https://evil.example",
          data: { type: "BMAD_EXTENSION_READY" },
        })
      );
    });

    expect(result.current.isInstalled).toBe(false);
    expect(result.current.isConnected).toBe(false);
  });

  it("syncToExtension fetches token and posts message", async () => {
    mockedHttpClient.mockResolvedValue({ token: "test-jwt", expiresIn: 3600 });
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { result } = renderHook(() => useExtensionSync(null));

    await act(async () => {
      await result.current.syncToExtension();
    });

    expect(mockedHttpClient).toHaveBeenCalledWith("/api/extension/auth-token", {
      method: "POST",
      validate: expect.any(Function),
    });
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        type: "BMAD_SYNC_TOKEN",
        token: "test-jwt",
      },
      window.location.origin
    );
  });

  it("syncToExtension logs errors and does not throw", async () => {
    mockedHttpClient.mockRejectedValue(new Error("token error"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { result } = renderHook(() => useExtensionSync(null));

    await act(async () => {
      await expect(result.current.syncToExtension()).resolves.toBeUndefined();
    });

    expect(errorSpy).toHaveBeenCalledWith(
      "[Bmad] Failed to fetch extension token:",
      expect.any(Error)
    );
  });

  it("does not post a message when the backend returns no token", async () => {
    mockedHttpClient.mockResolvedValue({ token: "", expiresIn: 3600 });
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { result } = renderHook(() => useExtensionSync(null));

    await act(async () => {
      await result.current.syncToExtension();
    });

    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BMAD_SYNC_TOKEN" }),
      expect.anything()
    );
  });

  it("pings extension after listener mounts so a missed READY can recover", () => {
    const postMessageSpy = jest.spyOn(window, "postMessage");
    renderHook(() => useExtensionSync(null));
    expect(postMessageSpy).toHaveBeenCalledWith({ type: "BMAD_PING" }, window.location.origin);
  });

  it("auto-syncs when user is logged in and extension becomes installed", async () => {
    mockedHttpClient.mockResolvedValue({ token: "auto-jwt", expiresIn: 3600 });

    const { result } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-123" as string | null },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: window.location.origin,
          data: { type: "BMAD_EXTENSION_READY" },
        })
      );
    });

    await waitFor(() => {
      expect(result.current.isInstalled).toBe(true);
      expect(mockedHttpClient).toHaveBeenCalledWith("/api/extension/auth-token", {
        method: "POST",
        validate: expect.any(Function),
      });
    });
  });

  it("does not post the token when the user changes during the fetch (M2)", async () => {
    // fetch 期間登出：舊 token 絕不能在 BMAD_LOGOUT 之後又被送進 extension。
    let resolveFetch: (value: { token: string; expiresIn: number }) => void = () => {};
    mockedHttpClient.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { result, rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-123" as string | null },
    });

    // 不要讓 async act 與 rerender 的 sync act 重疊：React 19 的 act 只在
    // 最外層 scope 結束時 flush，巢狀 rerender 不會真的 commit，ref 就不會更新。
    const syncPromise = result.current.syncToExtension();
    // fetch 還沒回來時登出
    rerender({ userId: null });
    await act(async () => {
      resolveFetch({ token: "stale-jwt", expiresIn: 3600 });
      await syncPromise;
    });

    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BMAD_SYNC_TOKEN" }),
      expect.anything()
    );
    postMessageSpy.mockRestore();
  });

  it("does not start a token fetch after logout but before React commits (AV)", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: "Logged out successfully" }),
    } as Response);
    mockedHttpClient.mockResolvedValue({ token: "stale-jwt", expiresIn: 3600 });

    // 刻意不 rerender 成 null，模擬 AuthProvider 尚未 commit、userIdRef 仍是舊值。
    renderHook(() => useExtensionSync("viewer-123"));

    await act(async () => {
      await logout();
    });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: window.location.origin,
          data: { type: "BMAD_EXTENSION_READY" },
        })
      );
    });

    expect(mockedHttpClient).not.toHaveBeenCalled();
  });

  it("does not post a token when logout happens during the fetch without a rerender (AV)", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: "Logged out successfully" }),
    } as Response);

    let resolveFetch: (value: { token: string; expiresIn: number }) => void = () => {};
    mockedHttpClient.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { result } = renderHook(() => useExtensionSync("viewer-123"));

    const syncPromise = result.current.syncToExtension();
    await logout();
    resolveFetch({ token: "stale-jwt", expiresIn: 3600 });
    await syncPromise;

    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BMAD_SYNC_TOKEN" }),
      expect.anything()
    );
    postMessageSpy.mockRestore();
  });

  // 第 6 輪審查 FD：重裝 extension 後再收到 READY 要重新同步；
  // 間隔內的重複 READY 不重抓 token（auth-token 限額嚴）
  it("re-syncs on a later READY (reinstall) but throttles rapid repeats (FD)", async () => {
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    const dispatchReady = () =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window,
            origin: window.location.origin,
            data: { type: "BMAD_EXTENSION_READY" },
          })
        );
      });

    renderHook(() => useExtensionSync("viewer-123"));
    dispatchReady();
    await waitFor(() => expect(mockedHttpClient).toHaveBeenCalledTimes(1));

    // 間隔內連送兩次 READY：不重抓
    dispatchReady();
    dispatchReady();
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);

    // 超過最小間隔後再 READY（模擬重裝）：重新同步
    const realNow = Date.now;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => realNow() + 11_000);
    try {
      dispatchReady();
      await waitFor(() => expect(mockedHttpClient).toHaveBeenCalledTimes(2));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not fetch on repeat READY when logged out (FD)", async () => {
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    renderHook(() => useExtensionSync(null));

    for (let i = 0; i < 2; i++) {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window,
            origin: window.location.origin,
            data: { type: "BMAD_EXTENSION_READY" },
          })
        );
      });
    }
    await act(async () => {});
    expect(mockedHttpClient).not.toHaveBeenCalled();
  });
});
