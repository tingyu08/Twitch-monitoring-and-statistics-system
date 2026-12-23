/**
 * Content script heartbeat tests（第 6 輪審查 DA）。
 *
 * content script 在 import 時就以 window.location 決定行為並啟動計時器，
 * 所以每個測試都先裝好 window / document / chrome mock 再重新 import。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HEARTBEAT_INTERVAL_MS = 30 * 1000;

type PingListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void
) => unknown;

let runtime: {
  id?: string;
  sendMessage: ReturnType<typeof vi.fn>;
  onMessage: { addListener: ReturnType<typeof vi.fn> };
};
let pingListener: PingListener | null;

function installGlobals(): void {
  runtime = {
    id: "ext-id",
    sendMessage: vi.fn(() => Promise.resolve()),
    onMessage: {
      addListener: vi.fn((fn: PingListener) => {
        pingListener = fn;
      }),
    },
  };
  pingListener = null;
  vi.stubGlobal("chrome", { runtime });
  vi.stubGlobal("window", {
    location: { hostname: "www.twitch.tv", origin: "https://www.twitch.tv", pathname: "/foo" },
    addEventListener: vi.fn(),
    postMessage: vi.fn(),
  });
  vi.stubGlobal("document", {
    querySelector: vi.fn(() => ({ paused: false, ended: false, readyState: 4 })),
    // 第 6 輪審查 FC：預設前台，背景案例在測試內改這個屬性
    visibilityState: "visible",
  });
}

async function importContent(): Promise<void> {
  vi.resetModules();
  await import("../content/index");
}

describe("content script heartbeat (DA)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installGlobals();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
  });

  // 第 6 輪審查 ES：background 以 ping 探測存活，content script 需回應
  it("answers the background liveness ping", async () => {
    await importContent();
    if (!pingListener) throw new Error("no ping listener registered");
    const sendResponse = vi.fn();
    pingListener({ type: "BMAD_CONTENT_PING" }, {}, sendResponse);
    expect(sendResponse).toHaveBeenCalledWith({ alive: true });
  });

  it("ignores unrelated runtime messages", async () => {
    await importContent();
    if (!pingListener) throw new Error("no ping listener registered");
    const sendResponse = vi.fn();
    pingListener({ type: "OTHER" }, {}, sendResponse);
    pingListener(null, {}, sendResponse);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it("sends heartbeats while the extension context is valid", async () => {
    await importContent();
    vi.advanceTimersByTime(3000);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

    expect(runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(runtime.sendMessage.mock.calls[0][0]).toMatchObject({
      type: "HEARTBEAT",
      channel: "foo",
    });
  });

  // 第 6 輪審查 FC：背景分頁不送 heartbeat（只追蹤前台標籤）
  it("does not send heartbeats while the tab is hidden", async () => {
    (document as { visibilityState: string }).visibilityState = "hidden";
    await importContent();
    vi.advanceTimersByTime(3000);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);

    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });

  it("pauses heartbeats when hidden and resumes when visible again", async () => {
    await importContent();
    vi.advanceTimersByTime(3000);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);

    (document as { visibilityState: string }).visibilityState = "hidden";
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);

    (document as { visibilityState: string }).visibilityState = "visible";
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("stops the interval once chrome.runtime.id is gone (extension reloaded)", async () => {
    await importContent();
    vi.advanceTimersByTime(3000);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);

    delete runtime.id;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(0);

    runtime.id = "ext-id";
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 3);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("catches a synchronous 'context invalidated' throw and stops the interval", async () => {
    runtime.sendMessage.mockImplementation(() => {
      throw new Error("Extension context invalidated.");
    });
    await importContent();

    expect(() => vi.advanceTimersByTime(3000)).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejected sendMessage promise (no receiver)", async () => {
    runtime.sendMessage.mockImplementation(() =>
      Promise.reject(new Error("Receiving end does not exist."))
    );
    await importContent();
    vi.advanceTimersByTime(3000);
    await Promise.resolve();

    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });
});

// 第 6 輪審查 DH：dashboard 分頁的 token 同步 / 登出在 extension context 失效時
// 不可無聲遺失，要通知網頁 BMAD_EXTENSION_STALE。
describe("content script dashboard bridge (DH)", () => {
  // 第 6 輪審查 DT：改用 README 列出的正式網域
  const DASHBOARD_ORIGIN = "https://twitch-monitoring-and-statistics-sy.vercel.app";

  let dashRuntime: {
    id?: string;
    lastError?: { message: string };
    sendMessage: ReturnType<typeof vi.fn>;
    onMessage: { addListener: ReturnType<typeof vi.fn> };
  };
  let fakeWindow: {
    location: { hostname: string; origin: string; pathname: string };
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
    postMessage: ReturnType<typeof vi.fn>;
  };
  let listener: ((event: unknown) => void) | undefined;

  function installDashboardGlobals(): void {
    dashRuntime = {
      id: "ext-id",
      onMessage: { addListener: vi.fn() }, // 第 6 輪審查 ES：存活 ping listener
      sendMessage: vi.fn(
        (_message: unknown, callback?: (response?: { success?: boolean }) => void) => {
          if (callback) {
            callback({ success: true });
            return undefined;
          }
          return Promise.resolve();
        }
      ),
    };
    listener = undefined;
    fakeWindow = {
      location: {
        hostname: new URL(DASHBOARD_ORIGIN).hostname,
        origin: DASHBOARD_ORIGIN,
        pathname: "/zh-TW/dashboard",
      },
      addEventListener: vi.fn((type: string, handler: (event: unknown) => void) => {
        if (type === "message") listener = handler;
      }),
      removeEventListener: vi.fn(),
      postMessage: vi.fn(),
    };
    vi.stubGlobal("chrome", { runtime: dashRuntime });
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", { querySelector: vi.fn(() => null) });
  }

  function dispatch(data: unknown): void {
    if (!listener) throw new Error("dashboard listener not registered");
    listener({ source: fakeWindow, origin: DASHBOARD_ORIGIN, data });
  }

  function postedTypes(): unknown[] {
    return fakeWindow.postMessage.mock.calls.map(([message]) => (message as { type: string }).type);
  }

  beforeEach(() => {
    installDashboardGlobals();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("forwards token and reports success while the context is valid", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();

    dispatch({ type: "BMAD_SYNC_TOKEN", token: "jwt" });

    expect(dashRuntime.sendMessage).toHaveBeenCalledWith(
      { type: "SYNC_TOKEN", token: "jwt" },
      expect.any(Function)
    );
    expect(postedTypes()).toEqual(["BMAD_SYNC_SUCCESS"]);
  });

  it("posts STALE (not success) when SYNC_TOKEN throws context invalidated", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    dashRuntime.sendMessage.mockImplementation(() => {
      throw new Error("Extension context invalidated.");
    });

    expect(() => dispatch({ type: "BMAD_SYNC_TOKEN", token: "jwt" })).not.toThrow();
    expect(postedTypes()).toEqual(["BMAD_EXTENSION_STALE"]);
  });

  it("posts STALE when SYNC_TOKEN callback carries lastError", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    dashRuntime.sendMessage.mockImplementation((_message: unknown, callback?: () => void) => {
      dashRuntime.lastError = { message: "Receiving end does not exist." };
      callback?.();
      dashRuntime.lastError = undefined;
    });

    dispatch({ type: "BMAD_SYNC_TOKEN", token: "jwt" });
    expect(postedTypes()).toEqual(["BMAD_EXTENSION_STALE"]);
  });

  // 第 6 輪審查 PA：背景回 success:false 不得回報同步成功
  it("posts SYNC_FAILED (not STALE) when SYNC_TOKEN response is success:false (PA/PX)", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    dashRuntime.sendMessage.mockImplementation(
      (_message: unknown, callback?: (response?: { success?: boolean }) => void) => {
        callback?.({ success: false });
      }
    );

    dispatch({ type: "BMAD_SYNC_TOKEN", token: "jwt" });
    expect(postedTypes()).toEqual(["BMAD_SYNC_FAILED"]);
  });

  it("posts STALE when LOGOUT throws synchronously", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    dashRuntime.sendMessage.mockImplementation(() => {
      throw new Error("Extension context invalidated.");
    });

    expect(() => dispatch({ type: "BMAD_LOGOUT" })).not.toThrow();
    expect(postedTypes()).toEqual(["BMAD_EXTENSION_STALE"]);
  });

  it("posts STALE when the LOGOUT promise rejects", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    dashRuntime.sendMessage.mockImplementation(() =>
      Promise.reject(new Error("Receiving end does not exist."))
    );

    dispatch({ type: "BMAD_LOGOUT" });
    await Promise.resolve();
    await Promise.resolve();
    expect(postedTypes()).toEqual(["BMAD_EXTENSION_STALE"]);
  });

  it("does not post anything for a successful LOGOUT", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();

    dispatch({ type: "BMAD_LOGOUT" });
    await Promise.resolve();
    expect(dashRuntime.sendMessage).toHaveBeenCalledWith({ type: "LOGOUT" });
    expect(postedTypes()).toEqual([]);
  });

  it("an orphaned script answers PING with STALE instead of READY", async () => {
    await importContent();
    fakeWindow.postMessage.mockClear();
    delete dashRuntime.id;

    dispatch({ type: "BMAD_PING" });
    expect(postedTypes()).toEqual(["BMAD_EXTENSION_STALE"]);
  });

  it("an orphan steps aside when a re-injected script announces READY", async () => {
    await importContent();
    const handler = listener;

    dispatch({ type: "BMAD_EXTENSION_READY" });
    expect(fakeWindow.removeEventListener).not.toHaveBeenCalled();

    delete dashRuntime.id;
    dispatch({ type: "BMAD_EXTENSION_READY" });
    expect(fakeWindow.removeEventListener).toHaveBeenCalledWith("message", handler);
  });

  // 第 6 輪審查 DT：未列於 README 的 ...-system.vercel.app 不得掛 token bridge
  it("does not register the bridge on the unlisted ...-system.vercel.app origin", async () => {
    const unlisted = "https://twitch-monitoring-and-statistics-system.vercel.app";
    fakeWindow.location.hostname = new URL(unlisted).hostname;
    fakeWindow.location.origin = unlisted;

    await importContent();

    expect(listener).toBeUndefined();
    expect(postedTypes()).toEqual([]);
  });
});
