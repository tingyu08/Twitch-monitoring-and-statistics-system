import { act, renderHook, waitFor } from "@testing-library/react";

import { logout, resetAuthEpochForTests } from "@/lib/api/auth";
import { httpClient } from "@/lib/api/httpClient";
import { useExtensionSync } from "../useExtensionSync";

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: jest.fn(),
}));

const mockedHttpClient = httpClient as jest.MockedFunction<typeof httpClient>;

function dispatchExtensionMessage(type: string) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: window.location.origin,
        data: { type },
      })
    );
  });
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

// ABE：每次 fetch 各自一個 deferred，才能依序 resolve 舊帳號/新帳號的抓取。
function mockDeferredFetches() {
  const resolvers: Array<(value: { token: string; expiresIn: number }) => void> = [];
  const rejecters: Array<(error: Error) => void> = [];
  mockedHttpClient.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        resolvers.push(resolve);
        rejecters.push(reject);
      })
  );
  return { resolvers, rejecters };
}

function postedTokens(spy: jest.SpyInstance) {
  return spy.mock.calls
    .map((call) => call[0] as { type?: string; token?: string })
    .filter((message) => message?.type === "BMAD_SYNC_TOKEN")
    .map((message) => message.token);
}

describe("useExtensionSync", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedHttpClient.mockReset();
    resetAuthEpochForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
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

  // AAX 特徵測試：拆分前先鎖住重試/節流/續期行為，拆後不改仍須綠。
  it("retries fetch failures with capped backoff and stops after 5 retries (AAX)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockedHttpClient.mockRejectedValue(new Error("token error"));
    const { result } = renderHook(() => useExtensionSync("viewer-123"));

    await act(async () => {
      await result.current.syncToExtension();
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    for (const [delay, calls] of [
      [15_000, 2],
      [30_000, 3],
      [60_000, 4],
      [120_000, 5],
      [120_000, 6],
    ] as const) {
      await advance(delay - 1);
      expect(mockedHttpClient).toHaveBeenCalledTimes(calls - 1);
      await advance(1);
      expect(mockedHttpClient).toHaveBeenCalledTimes(calls);
    }
    await advance(600_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(6);
  });

  it("retries when the backend returns an empty token (AAX)", async () => {
    jest.useFakeTimers();
    mockedHttpClient.mockResolvedValue({ token: "", expiresIn: 3600 });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await advance(15_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
  });

  it("waits at least retryAfterMs before retrying, beyond the backoff cap (AAX)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockedHttpClient.mockRejectedValue(
      Object.assign(new Error("rate limited"), { retryAfterMs: 200_000 })
    );
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    await advance(120_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await advance(80_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
  });

  it("SYNC_FAILED disconnects and schedules a retry; SYNC_SUCCESS resets backoff (AAX)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockedHttpClient
      .mockRejectedValueOnce(new Error("token error"))
      .mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    await advance(15_000); // 重試成功送出 token，attempt 此時為 1
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);

    dispatchExtensionMessage("BMAD_SYNC_SUCCESS");
    expect(result.current.isConnected).toBe(true);
    dispatchExtensionMessage("BMAD_SYNC_FAILED");
    expect(result.current.isConnected).toBe(false);
    // SUCCESS 已歸零：15 秒後重抓（未歸零會是 30 秒）
    await advance(15_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(3);
  });

  it("schedules a delayed sync when throttled by the minimum interval (AAX)", async () => {
    jest.useFakeTimers();
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    await advance(5_000);
    await act(async () => {
      await result.current.syncToExtension();
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await advance(4_999);
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent syncs even after the minimum interval passes (AAX)", async () => {
    jest.useFakeTimers();
    let resolveFetch: (value: { token: string; expiresIn: number }) => void = () => {};
    mockedHttpClient.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    const syncPromise = result.current.syncToExtension();
    await advance(11_000);
    await act(async () => {
      await result.current.syncToExtension();
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFetch({ token: "jwt", expiresIn: 3600 });
      await syncPromise;
    });
  });

  it("renews on visibility return only after a full day, not with a pending retry (AAX)", async () => {
    jest.useFakeTimers();
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    expect(result.current.isInstalled).toBe(true);

    await advance(24 * 60 * 60 * 1000);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await advance(1);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
  });

  it("does not renew on visibility return while a retry timer is pending (AAX)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockedHttpClient.mockRejectedValue(new Error("token error"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    renderHook(() => useExtensionSync("viewer-123"));
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
  });

  it("clears the retry timer on unmount (AAX)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockedHttpClient.mockRejectedValue(new Error("token error"));
    const { result, unmount } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    const timersWithRetry = jest.getTimerCount();
    unmount();
    // retry timer 被清掉（其餘是測試環境自己的 timer，不歸零）
    expect(jest.getTimerCount()).toBe(timersWithRetry - 1);
    await advance(60_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
  });

  it("validate accepts only a non-empty string token with optional numeric expiresIn (AAX)", async () => {
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await result.current.syncToExtension();
    });
    const options = mockedHttpClient.mock.calls[0][1] as {
      validate: (data: unknown) => boolean;
    };
    expect(options.validate({ token: "x" })).toBe(true);
    expect(options.validate({ token: "x", expiresIn: 3600 })).toBe(true);
    expect(options.validate({ token: "" })).toBe(false);
    expect(options.validate({ token: 123 })).toBe(false);
    expect(options.validate({ token: ["x"] })).toBe(false);
    expect(options.validate({ token: "x", expiresIn: "3600" })).toBe(false);
    expect(options.validate(null)).toBe(false);
  });

  it("does not post the token when unmounted or switched to another user during fetch (AAX)", async () => {
    let resolveFetch: (value: { token: string; expiresIn: number }) => void = () => {};
    mockedHttpClient.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const first = renderHook(() => useExtensionSync("viewer-a"));
    const firstSync = first.result.current.syncToExtension();
    first.unmount();
    await act(async () => {
      resolveFetch({ token: "stale-jwt", expiresIn: 3600 });
      await firstSync;
    });
    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BMAD_SYNC_TOKEN" }),
      expect.anything()
    );

    const second = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    const secondSync = second.result.current.syncToExtension();
    second.rerender({ userId: "viewer-b" });
    await act(async () => {
      resolveFetch({ token: "a-jwt", expiresIn: 3600 });
      await secondSync;
    });
    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BMAD_SYNC_TOKEN" }),
      expect.anything()
    );
  });

  it("logout before or during fetch does not schedule a retry (AAX)", async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: "Logged out successfully" }),
    } as Response);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    mockedHttpClient.mockResolvedValue({ token: "jwt", expiresIn: 3600 });
    const { result } = renderHook(() => useExtensionSync("viewer-123"));
    await act(async () => {
      await logout();
    });
    await act(async () => {
      await result.current.syncToExtension();
    });
    const beforeLogs = () =>
      logSpy.mock.calls.filter((call) => String(call[0]).includes("Logged out before token fetch"))
        .length;
    expect(beforeLogs()).toBe(1);
    expect(mockedHttpClient).not.toHaveBeenCalled();
    await advance(60_000);
    expect(beforeLogs()).toBe(1);

    resetAuthEpochForTests();
    let resolveFetch: (value: { token: string; expiresIn: number }) => void = () => {};
    mockedHttpClient.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const second = renderHook(() => useExtensionSync("viewer-456"));
    const syncPromise = second.result.current.syncToExtension();
    await act(async () => {
      await logout();
    });
    await act(async () => {
      resolveFetch({ token: "stale-jwt", expiresIn: 3600 });
      await syncPromise;
    });
    await advance(60_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    expect(beforeLogs()).toBe(1);
  });

  // ABE：fetch 進行中換帳號，新帳號的同步被 in-flight 擋下後，
  // 舊 fetch 回來跳過送 token 時必須補抓新帳號，否則要等 READY/24 小時續期。
  it("re-syncs the new user when the account switches during fetch (ABE)", async () => {
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);

    rerender({ userId: "viewer-b" });
    // B 的 effect 同步確實被 in-flight 擋下（還沒補抓）
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    // 舊 token 不送、立即補抓 B（不受 10 秒最小間隔限制）
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
    expect(postedTokens(postMessageSpy)).toEqual([]);

    await act(async () => {
      resolvers[1]({ token: "b-jwt", expiresIn: 3600 });
    });
    expect(postedTokens(postMessageSpy)).toEqual(["b-jwt"]);
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
  });

  it("only syncs the final user across A->B->C and switches during the re-sync (ABE)", async () => {
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    rerender({ userId: "viewer-b" });
    rerender({ userId: "viewer-c" });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);

    // 補抓 C 的 fetch 進行中再換人，補抓也要再補一次
    rerender({ userId: "viewer-d" });
    await act(async () => {
      resolvers[1]({ token: "c-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(3);
    await act(async () => {
      resolvers[2]({ token: "d-jwt", expiresIn: 3600 });
    });
    expect(postedTokens(postMessageSpy)).toEqual(["d-jwt"]);
  });

  it("re-syncs after A->null->B during fetch, but not after A->null (ABE)", async () => {
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    rerender({ userId: null });
    rerender({ userId: "viewer-b" });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]({ token: "b-jwt", expiresIn: 3600 });
    });
    expect(postedTokens(postMessageSpy)).toEqual(["b-jwt"]);

    const second = mockDeferredFetches();
    const loggedOut = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    expect(mockedHttpClient).toHaveBeenCalledTimes(3);
    loggedOut.rerender({ userId: null });
    await act(async () => {
      second.resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(3);
    expect(postedTokens(postMessageSpy)).toEqual(["b-jwt"]);
  });

  it("does not re-fetch when switching back A->B->A during fetch (ABE)", async () => {
    jest.useFakeTimers();
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    rerender({ userId: "viewer-b" });
    rerender({ userId: "viewer-a" });
    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    expect(postedTokens(postMessageSpy)).toEqual(["a-jwt"]);
    // 也不能留下被 throttle 延遲的補抓 timer
    await advance(10_000);
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
  });

  it("immediately re-syncs B when A's fetch fails after switching, then backs off for B (ABE)", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
    const { resolvers, rejecters } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    rerender({ userId: "viewer-b" });

    // A 的 429（限流 key 按 viewer 分）不該讓 B 等 retryAfterMs
    await act(async () => {
      rejecters[0](Object.assign(new Error("rate limited"), { retryAfterMs: 200_000 }));
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);

    // B 自己失敗才退避，且從 15 秒起算（不繼承 A 的計數）
    await act(async () => {
      rejecters[1](new Error("token error"));
    });
    await advance(14_999);
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mockedHttpClient).toHaveBeenCalledTimes(3);
    await act(async () => {
      resolvers[2]({ token: "b-jwt", expiresIn: 3600 });
    });
    expect(postedTokens(postMessageSpy)).toEqual(["b-jwt"]);
  });

  it("does not re-sync when unmounted after switching during fetch (ABE)", async () => {
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { rerender, unmount } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    rerender({ userId: "viewer-b" });
    unmount();
    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    expect(postedTokens(postMessageSpy)).toEqual([]);
  });

  it("does not re-sync before extension is installed; READY later syncs B (ABE)", async () => {
    const { resolvers } = mockDeferredFetches();
    const postMessageSpy = jest.spyOn(window, "postMessage");
    const { result, rerender } = renderHook(({ userId }) => useExtensionSync(userId), {
      initialProps: { userId: "viewer-a" as string | null },
    });
    const syncPromise = result.current.syncToExtension();
    rerender({ userId: "viewer-b" });
    await act(async () => {
      resolvers[0]({ token: "a-jwt", expiresIn: 3600 });
      await syncPromise;
    });
    expect(mockedHttpClient).toHaveBeenCalledTimes(1);
    expect(postedTokens(postMessageSpy)).toEqual([]);

    dispatchExtensionMessage("BMAD_EXTENSION_READY");
    await act(async () => {});
    expect(mockedHttpClient).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]({ token: "b-jwt", expiresIn: 3600 });
    });
    expect(postedTokens(postMessageSpy)).toEqual(["b-jwt"]);
  });
});
