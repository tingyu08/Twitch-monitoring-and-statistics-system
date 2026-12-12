/**
 * Content script heartbeat tests（第 6 輪審查 DA）。
 *
 * content script 在 import 時就以 window.location 決定行為並啟動計時器，
 * 所以每個測試都先裝好 window / document / chrome mock 再重新 import。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HEARTBEAT_INTERVAL_MS = 30 * 1000;

let runtime: { id?: string; sendMessage: ReturnType<typeof vi.fn> };

function installGlobals(): void {
  runtime = {
    id: "ext-id",
    sendMessage: vi.fn(() => Promise.resolve()),
  };
  vi.stubGlobal("chrome", { runtime });
  vi.stubGlobal("window", {
    location: { hostname: "www.twitch.tv", origin: "https://www.twitch.tv", pathname: "/foo" },
    addEventListener: vi.fn(),
    postMessage: vi.fn(),
  });
  vi.stubGlobal("document", {
    querySelector: vi.fn(() => ({ paused: false, ended: false, readyState: 4 })),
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
