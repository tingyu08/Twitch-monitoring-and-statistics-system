/**
 * Background service worker tests.
 *
 * The module registers listeners and calls initialize() as a side effect of
 * import, so every test imports it fresh via vi.resetModules() after
 * installing a hand-written globalThis.chrome mock, and drives it only
 * through the captured listeners.
 *
 * NOTE: these tests are not run in the review environment (project code is
 * never executed there); run `cd extension && npm test` before deploy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HeartbeatSuccessResponse } from "../heartbeat-contract";
import type { StatusResponse } from "../messages";

// 改用 README 列出的正式網域
const DASHBOARD_URL = "https://twitch-monitoring-and-statistics-sy.vercel.app/dashboard";
const UNLISTED_DASHBOARD_URL =
  "https://twitch-monitoring-and-statistics-system.vercel.app/dashboard";
const PENDING_SESSIONS_KEY = "bmadPendingSessions";
const VIEWER_A = "viewer-a";
const VIEWER_B = "viewer-b";

function makeJwt(viewerId: string): string {
  const payload = btoa(JSON.stringify({ viewerId }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `header.${payload}.signature`;
}

interface PendingItem {
  id?: string;
  channel: string;
  startTime: string;
  heartbeatCount: number;
  viewerId: string | null;
  pendingAttempts: number;
}

type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
type AlarmListener = Parameters<typeof chrome.alarms.onAlarm.addListener>[0];
type StartupListener = Parameters<typeof chrome.runtime.onStartup.addListener>[0];
type InstalledListener = Parameters<typeof chrome.runtime.onInstalled.addListener>[0];
type FetchResponse = { ok: boolean; status: number; json?: () => Promise<unknown> };

let store: Map<string, unknown>;
let messageListener: MessageListener | null;
let alarmListener: AlarmListener | null;
let startupListener: StartupListener | null;
let installedListener: InstalledListener | null;
let openTabs: Array<{ id?: number; url: string; discarded?: boolean; status?: string }>;
// 有「本 runtime」存活 content script（會回應 ping）的分頁
let liveTabs: Set<number>;
let alarms: Map<string, { name: string }>;
let deferredGets: Array<{ snapshot: Record<string, unknown>; resolve: () => void }>;
let deferNextGet: boolean;
let failNextAlarmGet: boolean;
// 回 true 的 storage.set 模擬配額不足而 reject
let failSetWhen: ((items: Record<string, unknown>) => boolean) | null;
let fetchImpl: ((url: string) => Promise<FetchResponse>) | null;
// 記錄 fetch init 以斷言逾時 signal
let fetchInits: Array<RequestInit | undefined>;

// Real chrome.storage.local serializes values on set and hands back fresh
// copies on get, so callers never share an object with storage. The mock
// must do the same: returning live references lets the code under test
// mutate the store (and its own earlier reads) by accident.
function storageSnapshot(keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (store.has(key)) out[key] = structuredClone(store.get(key));
  }
  return out;
}

function installChromeMock(): void {
  store = new Map();
  messageListener = null;
  alarmListener = null;
  startupListener = null;
  installedListener = null;
  openTabs = [];
  liveTabs = new Set();
  alarms = new Map();
  deferredGets = [];
  deferNextGet = false;
  failNextAlarmGet = false;
  failSetWhen = null;
  fetchImpl = null;
  fetchInits = [];

  const mock = {
    storage: {
      local: {
        get: vi.fn((keys: string[]) => {
          const snapshot = storageSnapshot(keys);
          if (deferNextGet) {
            deferNextGet = false;
            return new Promise<Record<string, unknown>>((resolve) => {
              deferredGets.push({ snapshot, resolve: () => resolve(snapshot) });
            });
          }
          return Promise.resolve(snapshot);
        }),
        set: vi.fn((items: Record<string, unknown>) => {
          if (failSetWhen?.(items)) return Promise.reject(new Error("quota exceeded"));
          for (const [key, value] of Object.entries(items)) {
            store.set(key, structuredClone(value));
          }
          return Promise.resolve();
        }),
        remove: vi.fn((keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
          return Promise.resolve();
        }),
        // 記錄 access level 收緊呼叫供斷言
        setAccessLevel: vi.fn(() => Promise.resolve()),
      },
    },
    runtime: {
      onMessage: {
        addListener: vi.fn((fn: MessageListener) => {
          messageListener = fn;
        }),
      },
      onStartup: {
        addListener: vi.fn((fn: StartupListener) => {
          startupListener = fn;
        }),
      },
      onInstalled: {
        addListener: vi.fn((fn: InstalledListener) => {
          installedListener = fn;
        }),
      },
      getManifest: vi.fn(() => ({
        content_scripts: [
          {
            matches: ["*://*.twitch.tv/*", "https://dash.example/*"],
            js: ["assets/content.js"],
          },
        ],
      })),
    },
    tabs: {
      query: vi.fn(() => Promise.resolve(openTabs)),
      // 只有存活實例會回應 ping；否則同 Chrome 以「無接收端」reject
      sendMessage: vi.fn((tabId: number, message: { type?: string }) =>
        liveTabs.has(tabId) && message.type === "BMAD_CONTENT_PING"
          ? Promise.resolve({ alive: true })
          : Promise.reject(new Error("Receiving end does not exist."))
      ),
    },
    scripting: {
      // 注入成功後新 content script 會回應 ping
      executeScript: vi.fn((injection: { target: { tabId: number } }) => {
        const tabId = injection.target.tabId;
        if (tabId === 13) return Promise.reject(new Error("Cannot access contents of the page"));
        liveTabs.add(tabId);
        return Promise.resolve([]);
      }),
    },
    alarms: {
      get: vi.fn((name: string) => {
        if (failNextAlarmGet) {
          failNextAlarmGet = false;
          return Promise.reject(new Error("alarms.get failed"));
        }
        return Promise.resolve(alarms.get(name));
      }),
      create: vi.fn((name: string) => {
        alarms.set(name, { name });
      }),
      clear: vi.fn((name: string) => {
        alarms.delete(name);
        return Promise.resolve(true);
      }),
      onAlarm: {
        addListener: vi.fn((fn: AlarmListener) => {
          alarmListener = fn;
        }),
      },
    },
  };

  vi.stubGlobal("chrome", mock);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (!fetchImpl) throw new Error("fetch called without fetchImpl");
      fetchInits.push(init);
      return fetchImpl(url);
    })
  );
}

async function importBackground(): Promise<void> {
  vi.resetModules();
  await import("../background/index");
}

function getPending(): PendingItem[] {
  const stored = store.get(PENDING_SESSIONS_KEY);
  return Array.isArray(stored) ? (stored as PendingItem[]) : [];
}

function sendMessage(
  message: Record<string, unknown>,
  senderUrl = DASHBOARD_URL
): Promise<unknown> {
  return new Promise((resolve) => {
    if (!messageListener) throw new Error("no message listener registered");
    messageListener(message, { url: senderUrl }, (response) => resolve(response));
  });
}

async function fireAlarm(): Promise<void> {
  if (!alarmListener) throw new Error("no alarm listener registered");
  // alarm listener 已改同步 + void IIFE（misused-promise），
  // 測試改以 flush 等 microtask 鏈跑完，不再 await listener 回傳值。
  // 產品碼建立 alarm 時不帶 persistAcrossSessions，Chrome 預設為 true
  alarmListener({
    name: "bmad-submit-session",
    scheduledTime: Date.now(),
    persistAcrossSessions: true,
  });
  await flush();
}

function resolveDeferredGets(): void {
  const queued = deferredGets;
  deferredGets = [];
  for (const entry of queued) entry.resolve();
}

// 實際注入 content script 檔案的呼叫
function fileInjections(): Array<{ target: { tabId: number }; files?: string[] }> {
  return vi
    .mocked(chrome.scripting.executeScript)
    .mock.calls.map(([injection]) => injection as { target: { tabId: number }; files?: string[] })
    .filter((injection) => injection.files !== undefined);
}

/** Yield to the microtask queue only (safe under fake timers). */
async function flush(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await Promise.resolve();
  }
}

function seedViewerA(): void {
  store.set("bmadToken", makeJwt(VIEWER_A));
  store.set("bmadViewerId", VIEWER_A);
}

describe("background service worker (stage Q)", () => {
  beforeEach(() => {
    installChromeMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
  });

  // token 所在 storage.local 須收緊為 trusted contexts，
  // content script（untrusted）讀不到。
  it("restricts storage.local access level to TRUSTED_CONTEXTS on startup", async () => {
    await importBackground();
    expect(chrome.storage.local.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  });

  // initialize 失敗須清掉快取的 promise，onStartup 才能重試；
  // 否則 alarm 永遠建不起來、週期送出停擺。
  it("retries initialize on startup after the first attempt fails", async () => {
    failNextAlarmGet = true;
    await importBackground();
    await flush();
    expect(alarms.size).toBe(0);

    if (!startupListener) throw new Error("no startup listener registered");
    startupListener();
    await flush();

    expect(alarms.size).toBe(1);
  });

  describe("H3: cold start must not overwrite logout / account switch", () => {
    it("LOGOUT dispatched while the storage read is pending is not overwritten by the late read", async () => {
      seedViewerA();
      store.set("bmadCurrentSession", {
        channel: "live1",
        startTime: new Date().toISOString(),
        heartbeatCount: 5,
        viewerId: VIEWER_A,
      });
      deferNextGet = true;
      await importBackground();
      expect(startupListener).not.toBeNull();

      const logoutResponse = sendMessage({ type: "LOGOUT" });
      // The late read resolves with the pre-logout snapshot (call-time).
      resolveDeferredGets();
      await expect(logoutResponse).resolves.toEqual({ success: true });
      await flush();

      expect(store.has("bmadToken")).toBe(false);
      expect(store.has("bmadViewerId")).toBe(false);
      expect(store.has("bmadCurrentSession")).toBe(false);
      expect(store.has(PENDING_SESSIONS_KEY)).toBe(false);
      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual({ isAuthenticated: false, currentChannel: null, heartbeatCount: 0 });
    });

    it("SYNC_TOKEN to another viewer while the storage read is pending wins over the late read", async () => {
      seedViewerA();
      store.set("bmadCurrentSession", {
        channel: "live1",
        startTime: new Date().toISOString(),
        heartbeatCount: 5,
        viewerId: VIEWER_A,
      });
      deferNextGet = true;
      await importBackground();

      const tokenB = makeJwt(VIEWER_B);
      const syncResponse = sendMessage({ type: "SYNC_TOKEN", token: tokenB });
      resolveDeferredGets();
      await expect(syncResponse).resolves.toEqual({ success: true });
      await flush();

      expect(store.get("bmadToken")).toBe(tokenB);
      expect(store.get("bmadViewerId")).toBe(VIEWER_B);
      // A's session was dropped by the account switch, not restored.
      expect(store.has("bmadCurrentSession")).toBe(false);
    });

    // 未列於 README 的 ...-system.vercel.app 不是可信 dashboard 來源
    it("rejects SYNC_TOKEN from the unlisted ...-system.vercel.app origin", async () => {
      await importBackground();
      await flush();

      const response = await sendMessage(
        { type: "SYNC_TOKEN", token: makeJwt(VIEWER_A) },
        UNLISTED_DASHBOARD_URL
      );
      expect(response).toEqual({ success: false, error: "Untrusted sender" });
      expect(store.has("bmadToken")).toBe(false);
    });

    it("HEARTBEAT before init is stamped with the loaded viewerId", async () => {
      seedViewerA();
      deferNextGet = true;
      await importBackground();

      const ack = await sendMessage({
        type: "HEARTBEAT",
        channel: "live1",
        timestamp: new Date().toISOString(),
      });
      expect(ack).toEqual({ success: true });
      resolveDeferredGets();
      await vi.waitFor(() => {
        const session = store.get("bmadCurrentSession") as { viewerId?: string } | undefined;
        expect(session?.viewerId).toBe(VIEWER_A);
      });

      openTabs = [{ id: 1, url: "https://www.twitch.tv/live1" }];
      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual({ isAuthenticated: true, currentChannel: "live1", heartbeatCount: 1 });
    });
  });

  describe("M2: pending retry budget", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("live submit failing 500 through all backoff retries stays in pending, and the same-tick retry keeps it", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status: 500 });
      await importBackground();

      await sendMessage({ type: "HEARTBEAT", channel: "ch1", timestamp: new Date().toISOString() });
      // Switch channels: the old session is submitted with backoff (1s/2s/4s).
      void sendMessage({ type: "HEARTBEAT", channel: "ch2", timestamp: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(8000);
      await flush();

      let pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]!.channel).toBe("ch1");
      expect(pending[0]!.pendingAttempts).toBe(0);

      // Same tick: alarm submits ch2 (live, backoff) then retries pending.
      const alarm = fireAlarm();
      await vi.advanceTimersByTimeAsync(8000);
      await alarm;
      await flush();

      pending = getPending();
      expect(pending).toHaveLength(2);
      const ch1 = pending.find((s) => s.channel === "ch1");
      const ch2 = pending.find((s) => s.channel === "ch2");
      expect(ch1?.pendingAttempts).toBe(1);
      expect(ch2?.pendingAttempts).toBe(0);

      // Backend recovers: next alarm drains everything.
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await fireAlarm();
      await flush();
      expect(getPending()).toHaveLength(0);
      // 心跳 fetch 帶逾時 signal，半開連線不會永遠卡住
      expect(fetchInits.length).toBeGreaterThan(0);
      expect(fetchInits.every((init) => init?.signal instanceof AbortSignal)).toBe(true);
    });

    // fetch reject（逾時 TimeoutError）走 transient，session 留 pending
    it("fetch timeout rejection keeps session in pending (LE/LJ)", async () => {
      seedViewerA();
      store.set(PENDING_SESSIONS_KEY, [
        {
          id: "t1",
          channel: "timeout-ch",
          startTime: new Date().toISOString(),
          heartbeatCount: 2,
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        },
      ]);
      fetchImpl = () => Promise.reject(new DOMException("The operation timed out", "TimeoutError"));
      await importBackground();
      await fireAlarm();
      await flush();

      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]!.channel).toBe("timeout-ch");
      expect(pending[0]!.pendingAttempts).toBe(1);
      expect(fetchInits.every((init) => init?.signal instanceof AbortSignal)).toBe(true);
    });

    it("a session saved while the retry loop is in flight survives the merge write-back", async () => {
      seedViewerA();
      const startTime = new Date().toISOString();
      store.set(PENDING_SESSIONS_KEY, [
        {
          id: "a1",
          channel: "old",
          startTime,
          heartbeatCount: 2,
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        },
      ]);
      let resolveFetchA!: (value: FetchResponse) => void;
      let firstFetch = true;
      fetchImpl = () => {
        if (firstFetch) {
          firstFetch = false;
          return new Promise<FetchResponse>((resolve) => {
            resolveFetchA = resolve;
          });
        }
        return Promise.resolve({ ok: false, status: 500 });
      };
      await importBackground();

      // Start the retry loop; its fetch for the old session stays pending.
      // (The module's own initialize() retry holds the guard and does this
      // loop; the alarm's retry returns early on the guard.)
      const alarmPromise = fireAlarm();
      await flush();
      // Meanwhile a live channel switch saves a new pending session.
      await sendMessage({
        type: "HEARTBEAT",
        channel: "live1",
        timestamp: new Date().toISOString(),
      });
      void sendMessage({
        type: "HEARTBEAT",
        channel: "live2",
        timestamp: new Date().toISOString(),
      });
      await vi.advanceTimersByTimeAsync(8000);
      await flush();
      expect(getPending().some((s) => s.channel === "live1")).toBe(true);

      // The retry loop's fetch finally fails; the merge must keep both.
      resolveFetchA({ ok: false, status: 500 });
      await alarmPromise;
      await flush();
      const pending = getPending();
      expect(pending).toHaveLength(2);
      expect(pending.some((s) => s.channel === "old" && s.pendingAttempts === 1)).toBe(true);
      expect(pending.some((s) => s.channel === "live1")).toBe(true);
    });

    it("logout during savePendingSession's get/set does not resurrect the session", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status: 500 });
      await importBackground();

      await sendMessage({ type: "HEARTBEAT", channel: "ch1", timestamp: new Date().toISOString() });
      deferNextGet = true;
      void sendMessage({ type: "HEARTBEAT", channel: "ch2", timestamp: new Date().toISOString() });
      // Run the backoff; the save's storage read stays deferred.
      await vi.advanceTimersByTimeAsync(8000);
      await flush();
      expect(deferredGets).toHaveLength(1);

      const logoutResponse = sendMessage({ type: "LOGOUT" });
      resolveDeferredGets();
      await expect(logoutResponse).resolves.toEqual({ success: true });
      await flush();

      expect(store.has(PENDING_SESSIONS_KEY)).toBe(false);
      expect(store.has("bmadToken")).toBe(false);
    });
  });

  describe("pending cap and heartbeat gap", () => {
    it("retries at most 15 pending sessions per tick", async () => {
      seedViewerA();
      const startTime = new Date().toISOString();
      store.set(
        PENDING_SESSIONS_KEY,
        Array.from({ length: 20 }, (_, i) => ({
          id: `p${i}`,
          channel: `ch${i}`,
          startTime,
          heartbeatCount: 2,
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        }))
      );
      let fetchCount = 0;
      fetchImpl = () => {
        fetchCount++;
        return Promise.resolve({ ok: true, status: 200 });
      };

      await importBackground();
      await flush();

      expect(fetchCount).toBe(15);
      expect(getPending()).toHaveLength(5);
    });

    it("same-channel heartbeat after a long gap starts a new session", async () => {
      seedViewerA();
      const oldStart = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      store.set("bmadCurrentSession", {
        channel: "live1",
        startTime: oldStart,
        heartbeatCount: 2,
        viewerId: VIEWER_A,
      });
      let fetchCount = 0;
      fetchImpl = () => {
        fetchCount++;
        return Promise.resolve({ ok: true, status: 200 });
      };
      await importBackground();
      await flush();

      const now = new Date().toISOString();
      await sendMessage({ type: "HEARTBEAT", channel: "live1", timestamp: now });
      await flush();

      // 舊段被提交，新段從這次 heartbeat 起算
      expect(fetchCount).toBeGreaterThanOrEqual(1);
      const status = (await sendMessage({ type: "GET_STATUS" })) as {
        heartbeatCount: number;
      };
      expect(status.heartbeatCount).toBe(1);
      const current = store.get("bmadCurrentSession") as { startTime: string };
      expect(current.startTime).toBe(now);
    });
  });

  describe("M2: pending expiry", () => {
    it("pending sessions older than 24h are pruned even while logged out", async () => {
      const oldStart = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      store.set(PENDING_SESSIONS_KEY, [
        {
          id: "old-1",
          channel: "old",
          startTime: oldStart,
          heartbeatCount: 4,
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        },
      ]);
      await importBackground();
      await vi.waitFor(() => expect(getPending()).toHaveLength(0));
    });
  });

  describe("M2: worker restart mid-loop", () => {
    it("re-importing the module mid-loop leaves no duplicate pending sessions", async () => {
      seedViewerA();
      const startTime = new Date().toISOString();
      store.set(PENDING_SESSIONS_KEY, [
        {
          id: "a1",
          channel: "old",
          startTime,
          heartbeatCount: 2,
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        },
      ]);
      let resolveFetchA!: (value: FetchResponse) => void;
      let firstFetch = true;
      fetchImpl = () => {
        if (firstFetch) {
          firstFetch = false;
          return new Promise<FetchResponse>((resolve) => {
            resolveFetchA = resolve;
          });
        }
        return Promise.resolve({ ok: false, status: 500 });
      };
      await importBackground();

      // Instance 1 starts its retry loop and suspends on the deferred fetch.
      const alarmPromise = fireAlarm();
      await flush();

      // Worker "dies" and restarts: fresh module instance, same storage.
      await importBackground();
      await flush();
      // Instance 2's retry already ran (fetch 500) and wrote back once.
      await vi.waitFor(() => {
        const pending = getPending();
        expect(pending).toHaveLength(1);
        expect(pending[0]!.pendingAttempts).toBe(1);
      });

      // Instance 1's loop finally finishes; its merge must not duplicate.
      resolveFetchA({ ok: false, status: 500 });
      await alarmPromise;
      await flush();
      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]!.channel).toBe("old");
    });
  });
  describe("AY: SYNC_TOKEN / LOGOUT serialization", () => {
    it("slow token set cannot resurrect token after a later logout", async () => {
      await importBackground();
      const chromeMock = (globalThis as unknown as { chrome: typeof chrome }).chrome;
      let resolveSet!: () => void;
      chromeMock.storage.local.set = vi.fn(
        (items: Record<string, unknown>) =>
          new Promise<void>((resolve) => {
            resolveSet = () => {
              for (const [key, value] of Object.entries(items)) store.set(key, value);
              resolve();
            };
          })
      );

      const syncResponse = sendMessage({ type: "SYNC_TOKEN", token: makeJwt(VIEWER_A) });
      await flush();
      const logoutResponse = sendMessage({ type: "LOGOUT" });
      await flush();
      resolveSet();

      await expect(syncResponse).resolves.toEqual({ success: true });
      await expect(logoutResponse).resolves.toEqual({ success: true });
      expect(store.has("bmadToken")).toBe(false);
      expect(store.has("bmadViewerId")).toBe(false);
    });

    it("slow logout remove cannot delete a later login token", async () => {
      seedViewerA();
      await importBackground();
      const chromeMock = (globalThis as unknown as { chrome: typeof chrome }).chrome;
      let resolveRemove!: () => void;
      chromeMock.storage.local.remove = vi.fn(
        (keys: string[]) =>
          new Promise<void>((resolve) => {
            resolveRemove = () => {
              for (const key of keys) store.delete(key);
              resolve();
            };
          })
      );

      const logoutResponse = sendMessage({ type: "LOGOUT" });
      await flush();
      const tokenB = makeJwt(VIEWER_B);
      const syncResponse = sendMessage({ type: "SYNC_TOKEN", token: tokenB });
      await flush();
      resolveRemove();

      await expect(logoutResponse).resolves.toEqual({ success: true });
      await expect(syncResponse).resolves.toEqual({ success: true });
      expect(store.get("bmadToken")).toBe(tokenB);
      expect(store.get("bmadViewerId")).toBe(VIEWER_B);
    });
  });

  // null 章 / 舊章的 session 在登入後同頻道持續觀看時要重新開段。
  describe("CL: re-stamp session after login on the same channel", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    async function heartbeat(channel: string): Promise<void> {
      await sendMessage({ type: "HEARTBEAT", channel, timestamp: new Date().toISOString() });
      await flush();
    }

    function submittedBodies(): Array<{
      auth: string;
      body: { duration: number; sentAt?: string | undefined; timestamp?: string };
    }> {
      const calls = vi.mocked(fetch).mock.calls as unknown as Array<[string, RequestInit]>;
      return calls
        .filter(([url]) => url.endsWith("/api/extension/heartbeat"))
        .map(([, init]) => ({
          auth: (init.headers as Record<string, string>).Authorization ?? "",
          body: JSON.parse(init.body as string) as {
            duration: number;
            sentAt?: string | undefined;
            timestamp?: string;
          },
        }));
    }

    it("(a) watching before login, then logging in: post-login time is attributed", async () => {
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await heartbeat("live1");
      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat("live1");
      expect((store.get("bmadCurrentSession") as { viewerId: unknown }).viewerId).toBeNull();

      const tokenA = makeJwt(VIEWER_A);
      await expect(sendMessage({ type: "SYNC_TOKEN", token: tokenA })).resolves.toEqual({
        success: true,
      });

      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat("live1");
      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat("live1");

      const current = store.get("bmadCurrentSession") as {
        viewerId: unknown;
        heartbeatCount: number;
      };
      expect(current.viewerId).toBe(VIEWER_A);
      expect(current.heartbeatCount).toBe(2);
      // Pre-login fragment was dropped, not attributed.
      expect(submittedBodies()).toHaveLength(0);

      await fireAlarm();
      await flush();
      const submitted = submittedBodies();
      expect(submitted).toHaveLength(1);
      expect(submitted[0]!.auth).toBe(`Bearer ${tokenA}`);
      expect(submitted[0]!.body.duration).toBe(60);
      // body 帶 sentAt（送出當下時間，後端校正時鐘誤差）
      expect(submitted[0]!.body.sentAt).toBeDefined();
      expect(Number.isNaN(new Date(submitted[0]!.body.sentAt as string).getTime())).toBe(false);
      expect(getPending()).toHaveLength(0);
    });

    it("(b) logout then login as the same viewer: post-login time is attributed", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await heartbeat("live1");
      await expect(sendMessage({ type: "LOGOUT" })).resolves.toEqual({ success: true });

      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat("live1");
      expect((store.get("bmadCurrentSession") as { viewerId: unknown }).viewerId).toBeNull();

      const tokenA = makeJwt(VIEWER_A);
      await expect(sendMessage({ type: "SYNC_TOKEN", token: tokenA })).resolves.toEqual({
        success: true,
      });

      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat("live1");

      expect((store.get("bmadCurrentSession") as { viewerId: unknown }).viewerId).toBe(VIEWER_A);
      expect(submittedBodies()).toHaveLength(0);

      await fireAlarm();
      await flush();
      const submitted = submittedBodies();
      expect(submitted).toHaveLength(1);
      expect(submitted[0]!.auth).toBe(`Bearer ${tokenA}`);
      expect(submitted[0]!.body.duration).toBe(30);
    });
  });

  // 更新/重載後重新注入已開分頁，否則舊分頁無聲停止記錄
  describe("DA: onInstalled re-injects content scripts into open tabs", () => {
    async function fireInstalled(reason: string): Promise<void> {
      if (!installedListener) throw new Error("no onInstalled listener registered");
      installedListener({ reason } as chrome.runtime.InstalledDetails);
      await flush();
    }

    it("injects manifest content script files into every matching tab on update", async () => {
      openTabs = [
        { id: 11, url: "https://www.twitch.tv/foo" },
        { id: 12, url: "https://dash.example/dashboard" },
        { url: "https://www.twitch.tv/no-id" },
        { id: 14, url: "https://www.twitch.tv/bar", discarded: true },
      ];
      await importBackground();
      await fireInstalled("update");

      expect(chrome.tabs.query).toHaveBeenCalledWith({
        url: ["*://*.twitch.tv/*", "https://dash.example/*"],
      });
      // 模組載入與 onInstalled 兩次掃描，每個分頁仍只注入一次
      expect(fileInjections()).toEqual([
        { target: { tabId: 11 }, files: ["assets/content.js"] },
        { target: { tabId: 12 }, files: ["assets/content.js"] },
      ]);
    });

    it("one failing tab does not stop injection into the others", async () => {
      openTabs = [
        { id: 13, url: "https://www.twitch.tv/blocked" },
        { id: 15, url: "https://www.twitch.tv/ok" },
      ];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await importBackground();
      await fireInstalled("install");

      const tabIds = fileInjections().map((injection) => injection.target.tabId);
      expect(tabIds.filter((id) => id === 15)).toHaveLength(1);
      // 注入失敗會清掉佔位，onInstalled 那一輪仍會重試
      expect(tabIds.filter((id) => id === 13)).toHaveLength(2);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it("does not run an extra pass on browser (chrome_update) updates", async () => {
      openTabs = [{ id: 11, url: "https://www.twitch.tv/foo" }];
      await importBackground();
      await flush();
      vi.mocked(chrome.tabs.query).mockClear();
      vi.mocked(chrome.scripting.executeScript).mockClear();
      await fireInstalled("chrome_update");

      expect(chrome.tabs.query).not.toHaveBeenCalled();
      expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    });
  });

  // 停用再啟用不觸發 onInstalled，模組載入時補注入失效分頁
  describe("EP: module load re-injects tabs without a live content script", () => {
    it("injects tabs whose content script does not answer the ping on load", async () => {
      openTabs = [
        { id: 11, url: "https://www.twitch.tv/foo", status: "complete" },
        { id: 12, url: "https://dash.example/dashboard", status: "complete" },
      ];
      await importBackground();
      await flush();

      expect(installedListener).not.toBeNull();
      expect(fileInjections().map((injection) => injection.target.tabId)).toEqual([11, 12]);
    });

    it("skips tabs that already have a live content script", async () => {
      openTabs = [
        { id: 11, url: "https://www.twitch.tv/foo", status: "complete" },
        { id: 12, url: "https://www.twitch.tv/bar", status: "complete" },
      ];
      liveTabs.add(11);
      await importBackground();
      await flush();

      expect(fileInjections().map((injection) => injection.target.tabId)).toEqual([12]);
      expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
        11,
        { type: "BMAD_CONTENT_PING" },
        { frameId: 0 }
      );
    });

    // 舊 orphan 留下的 globalThis 標記不再影響判斷，只看 ping
    it("re-injects when only an orphaned instance (stale marker, no ping reply) remains", async () => {
      openTabs = [{ id: 11, url: "https://www.twitch.tv/foo", status: "complete" }];
      const scope = globalThis as unknown as Record<string, unknown>;
      scope.__bmadContentScriptAlive = true;
      try {
        await importBackground();
        await flush();
      } finally {
        delete scope.__bmadContentScriptAlive;
      }

      expect(fileInjections().map((injection) => injection.target.tabId)).toEqual([11]);
    });

    it("does not mark a tab as injected when injection fails", async () => {
      openTabs = [{ id: 13, url: "https://www.twitch.tv/blocked", status: "complete" }];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await importBackground();
      await flush();
      installedListener?.({ reason: "update" } as chrome.runtime.InstalledDetails);
      await flush();

      expect(fileInjections().map((injection) => injection.target.tabId)).toEqual([13, 13]);
      warnSpy.mockRestore();
    });

    it("does not inject again when the service worker restarts", async () => {
      openTabs = [{ id: 11, url: "https://www.twitch.tv/foo", status: "complete" }];
      await importBackground();
      await flush();
      await importBackground();
      await flush();

      expect(fileInjections()).toHaveLength(1);
    });

    it("leaves still-loading tabs to the manifest injection", async () => {
      openTabs = [{ id: 11, url: "https://www.twitch.tv/foo", status: "loading" }];
      await importBackground();
      await flush();

      expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    });
  });

  // 401/403、429、其他 4xx 的提交分類
  // 與 25 秒 heartbeat 去重過去完全沒測，分類錯了會遺失或重複計時。
  // 三個入口都測：切頻道 live 提交、alarm 週期提交、pending 重試迴圈——
  // 同一狀態在不同入口的 fetch 次數與 pending 語意不同（例如 alarm 先存
  // pending 再送，rejected 要靠 removePendingSession 移除）。
  describe("submit status classification", () => {
    const BASE_TIME = new Date("2026-12-25T12:00:00.000Z").getTime();

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
    });

    function heartbeat(channel: string): Promise<unknown> {
      return sendMessage({
        type: "HEARTBEAT",
        channel,
        timestamp: new Date().toISOString(),
      });
    }

    function fetchBodies(): Array<{
      channelName: string;
      timestamp: string;
      duration: number;
      sentAt?: string | undefined;
    }> {
      return fetchInits.map((init) => {
        const parsed: unknown = JSON.parse(String(init?.body));
        const record =
          parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        return {
          channelName: typeof record.channelName === "string" ? record.channelName : "",
          timestamp: typeof record.timestamp === "string" ? record.timestamp : "",
          duration: typeof record.duration === "number" ? record.duration : 0,
          sentAt: typeof record.sentAt === "string" ? record.sentAt : undefined,
        };
      });
    }

    function seedPending(items: PendingItem[]): void {
      store.set(PENDING_SESSIONS_KEY, items);
    }

    function pendingItem(
      id: string,
      channel: string,
      pendingAttempts = 0,
      heartbeatCount = 2
    ): PendingItem {
      return {
        id,
        channel,
        startTime: new Date(BASE_TIME - 60_000).toISOString(),
        heartbeatCount,
        viewerId: VIEWER_A,
        pendingAttempts,
      };
    }

    /** 切頻道觸發 live 提交 ch1，並推進時間證明沒有退避重試。 */
    async function liveSwitchSubmit(status: number): Promise<void> {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();
      await heartbeat("ch2");
      await flush();
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
    }

    it.each([401, 403])(
      "live submit %i keeps session pending without retry, clears token but keeps viewerId",
      async (status) => {
        await liveSwitchSubmit(status);
        expect(fetchInits).toHaveLength(1);
        const pending = getPending();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          channel: "ch1",
          viewerId: VIEWER_A,
          pendingAttempts: 0,
        });
        expect(store.has("bmadToken")).toBe(false);
        expect(store.get("bmadViewerId")).toBe(VIEWER_A);
      }
    );

    it("live submit 429 keeps session pending without retry and keeps token", async () => {
      await liveSwitchSubmit(429);
      expect(fetchInits).toHaveLength(1);
      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ channel: "ch1", pendingAttempts: 0 });
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));
    });

    // 404/408 是暫時性（部署中/逾時），換頻道先落盤、
    // 退避重試後仍留 pending，不直接丟棄
    it.each([404, 408])(
      "live submit %i is transient: pre-saved pending kept after backoff",
      async (status) => {
        await liveSwitchSubmit(status);
        expect(fetchInits.length).toBeGreaterThan(1);
        const pending = getPending();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ channel: "ch1" });
        expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));
      }
    );

    it.each([400, 422])(
      "live submit %i is rejected permanently: no pending, no retry, token kept",
      async (status) => {
        await liveSwitchSubmit(status);
        expect(fetchInits).toHaveLength(1);
        expect(getPending()).toHaveLength(0);
        expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));
      }
    );

    it("alarm submit 401 keeps the pre-saved pending and clears token", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status: 401 });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();

      await fireAlarm();
      await flush();

      expect(fetchInits).toHaveLength(1);
      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ channel: "ch1", pendingAttempts: 0 });
      expect(store.has("bmadToken")).toBe(false);
      expect(store.get("bmadViewerId")).toBe(VIEWER_A);
    });

    // 真 bug：alarm 路徑 429 後同一 tick 又跑 pending 重試，等於立刻
    // 再打一次被限流的端點（違反「429 不立即重試」的設計註解）。
    it("alarm submit 429 fetches once per tick and never consumes attempts", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status: 429 });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();

      await fireAlarm();
      await flush();
      expect(fetchInits).toHaveLength(1);
      expect(getPending()).toHaveLength(1);
      expect(getPending()[0]!.pendingAttempts).toBe(0);
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));

      // 下一個 tick 才再試一次，attempts 仍不消耗
      await fireAlarm();
      await flush();
      expect(fetchInits).toHaveLength(2);
      expect(getPending()).toHaveLength(1);
      expect(getPending()[0]!.pendingAttempts).toBe(0);
    });

    it("alarm submit 400 removes the pre-saved pending (rejected)", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: false, status: 400 });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();

      await fireAlarm();
      await flush();
      expect(fetchInits).toHaveLength(1);
      expect(getPending()).toHaveLength(0);
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));

      await fireAlarm();
      await flush();
      expect(fetchInits).toHaveLength(1);
    });

    it("pending retry 429 stops at first item, attempts and tail untouched", async () => {
      seedViewerA();
      seedPending([pendingItem("p1", "old1", 2), pendingItem("p2", "old2", 0)]);
      fetchImpl = () => Promise.resolve({ ok: false, status: 429 });
      await importBackground();
      await flush();

      expect(fetchInits).toHaveLength(1);
      const pending = getPending();
      expect(pending).toHaveLength(2);
      expect(pending.find((s) => s.id === "p1")?.pendingAttempts).toBe(2);
      expect(pending.find((s) => s.id === "p2")?.pendingAttempts).toBe(0);
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));

      await fireAlarm();
      await flush();
      expect(fetchInits).toHaveLength(2);
      expect(getPending().find((s) => s.id === "p1")?.pendingAttempts).toBe(2);
    });

    it("pending retry 401 keeps everything, then re-sync uploads exactly once each", async () => {
      seedViewerA();
      const seeded = [pendingItem("p1", "old1", 1, 2), pendingItem("p2", "old2", 0, 4)];
      seedPending(seeded);
      fetchImpl = () => Promise.resolve({ ok: false, status: 401 });
      await importBackground();
      await flush();

      expect(fetchInits).toHaveLength(1);
      expect(store.has("bmadToken")).toBe(false);
      expect(store.get("bmadViewerId")).toBe(VIEWER_A);
      expect(getPending()).toHaveLength(2);
      expect(getPending().find((s) => s.id === "p1")?.pendingAttempts).toBe(1);

      // 同一人重新同步 token：下一個 alarm 恰好各上傳一次，內容不變
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await sendMessage({ type: "SYNC_TOKEN", token: makeJwt(VIEWER_A) });
      await fireAlarm();
      await flush();

      expect(getPending()).toHaveLength(0);
      expect(fetchInits).toHaveLength(3);
      const retryBodies = fetchBodies().slice(1);
      expect(
        retryBodies.map((body) => ({
          channelName: body.channelName,
          timestamp: body.timestamp,
          duration: body.duration,
        }))
      ).toEqual([
        { channelName: "old1", timestamp: seeded[0]?.startTime, duration: 60 },
        { channelName: "old2", timestamp: seeded[1]?.startTime, duration: 120 },
      ]);
      expect(retryBodies.every((body) => typeof body.sentAt === "string")).toBe(true);
    });

    // storage 守衛不可丟舊資料——無 id、缺 pendingAttempts 的
    // 舊版項目照常上傳；形狀壞掉的項目被清掉、不卡住佇列。
    it("legacy pending item without id/pendingAttempts still uploads, invalid item is cleaned", async () => {
      seedViewerA();
      store.set(PENDING_SESSIONS_KEY, [
        {
          channel: "legacy",
          startTime: new Date(BASE_TIME - 60_000).toISOString(),
          heartbeatCount: 2,
          viewerId: VIEWER_A,
        },
        { bogus: true },
      ]);
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await fireAlarm();
      await flush();

      expect(getPending()).toHaveLength(0);
      expect(fetchBodies().some((body) => body.channelName === "legacy")).toBe(true);
    });

    it("pending retry other 4xx drops that item and continues with the next", async () => {
      seedViewerA();
      seedPending([pendingItem("p1", "old1"), pendingItem("p2", "old2")]);
      let calls = 0;
      fetchImpl = () => {
        calls++;
        return Promise.resolve(
          calls === 1 ? { ok: false, status: 400 } : { ok: true, status: 200 }
        );
      };
      await importBackground();
      await flush();

      expect(fetchInits).toHaveLength(2);
      expect(getPending()).toHaveLength(0);
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_A));
    });

    it("401 in flight does not clear a token synced to another viewer meanwhile", async () => {
      seedViewerA();
      let resolveFetch!: (value: FetchResponse) => void;
      fetchImpl = () =>
        new Promise<FetchResponse>((resolve) => {
          resolveFetch = resolve;
        });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();
      await heartbeat("ch2");
      await flush();
      expect(fetchInits).toHaveLength(1);

      await sendMessage({ type: "SYNC_TOKEN", token: makeJwt(VIEWER_B) });
      resolveFetch({ ok: false, status: 401 });
      await flush();

      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_B));
      expect(store.get("bmadViewerId")).toBe(VIEWER_B);
      // 舊使用者的 session 不能存進新使用者的 pending
      expect(getPending()).toHaveLength(0);
    });

    it("401 does not delete a new token whose SYNC storage.set is still in flight (auth lock)", async () => {
      seedViewerA();
      let resolveFetch!: (value: FetchResponse) => void;
      fetchImpl = () =>
        new Promise<FetchResponse>((resolve) => {
          resolveFetch = resolve;
        });
      await importBackground();
      await flush();
      await heartbeat("ch1");
      await flush();
      await heartbeat("ch2");
      await flush();
      expect(fetchInits).toHaveLength(1);

      // SYNC 的 storage.set 已寫入但 promise 未 resolve：auth lock 被 SYNC
      // 持有，401 的清除必須等鎖並在鎖內重查，不能把新 token 從 storage 刪掉
      let resolveSyncSet!: () => void;
      const setMock = chrome.storage.local.set as unknown as {
        mockImplementationOnce: (fn: (items: Record<string, unknown>) => Promise<void>) => void;
      };
      setMock.mockImplementationOnce((items) => {
        for (const [key, value] of Object.entries(items)) {
          store.set(key, structuredClone(value));
        }
        return new Promise<void>((resolve) => {
          resolveSyncSet = resolve;
        });
      });
      const syncPromise = sendMessage({ type: "SYNC_TOKEN", token: makeJwt(VIEWER_B) });
      await flush();
      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_B));

      resolveFetch({ ok: false, status: 401 });
      await flush();
      resolveSyncSet();
      await syncPromise;
      await flush();

      expect(store.get("bmadToken")).toBe(makeJwt(VIEWER_B));
      expect(store.get("bmadViewerId")).toBe(VIEWER_B);
    });
  });

  describe("25s heartbeat dedup", () => {
    const BASE_TIME = new Date("2026-12-25T12:00:00.000Z").getTime();

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
    });

    function heartbeat(channel: string): Promise<unknown> {
      return sendMessage({
        type: "HEARTBEAT",
        channel,
        timestamp: new Date().toISOString(),
      });
    }

    function fetchDurations(): number[] {
      return fetchInits.map(
        (init) => (JSON.parse(String(init?.body)) as { duration: number }).duration
      );
    }

    it("same channel within 24999ms is ignored, at exactly 25000ms it counts", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await heartbeat("ch1");
      await flush();
      vi.setSystemTime(BASE_TIME + 24_999);
      await heartbeat("ch1");
      await flush();
      // 切頻道提交 ch1：只計到 1 次 heartbeat（30 秒），不是 60 秒
      await heartbeat("ch2");
      await flush();
      expect(fetchDurations()).toEqual([30]);

      // ch2 在 BASE+24999 計入；剛好 25000ms 後的下一則要計入
      vi.setSystemTime(BASE_TIME + 24_999 + 25_000);
      await heartbeat("ch2");
      await flush();
      await heartbeat("ch1");
      await flush();
      expect(fetchDurations()).toEqual([30, 60]);
    });

    it("two same-channel heartbeats fired synchronously count once", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      // 不 await 中間的處理：dedup check-and-set 必須同步完成
      void heartbeat("ch1");
      void heartbeat("ch1");
      await flush();
      await heartbeat("ch2");
      await flush();
      expect(fetchDurations()).toEqual([30]);
    });

    it("dedup blocks switching back to a channel counted within 25s, other channels unaffected", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await heartbeat("ch1");
      await flush();
      vi.setSystemTime(BASE_TIME + 1000);
      await heartbeat("ch2");
      await flush();
      expect(fetchDurations()).toEqual([30]);

      // ch1 在 25 秒內已計入：切回被整個忽略，不提交 ch2、session 不切換
      vi.setSystemTime(BASE_TIME + 2000);
      await heartbeat("ch1");
      await flush();
      expect(fetchDurations()).toEqual([30]);
      openTabs = [{ id: 1, url: "https://www.twitch.tv/ch2" }];
      const status = (await sendMessage({ type: "GET_STATUS" })) as {
        currentChannel: string | null;
        heartbeatCount: number;
      };
      expect(status.currentChannel).toBe("ch2");
      expect(status.heartbeatCount).toBe(1);

      vi.setSystemTime(BASE_TIME + 26_000);
      await heartbeat("ch1");
      await flush();
      expect(fetchDurations()).toEqual([30, 30]);
    });

    // 真 bug：系統時鐘回撥時 now-last 為負也 <25000，該頻道會被忽略
    // 到時鐘追上或 worker 重啟為止，觀看時數整段遺失。
    it("clock rollback does not wedge dedup: heartbeat after rollback still counts", async () => {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();

      await heartbeat("ch1");
      await flush();
      vi.setSystemTime(BASE_TIME - 60 * 60 * 1000);
      await heartbeat("ch1");
      await flush();
      await heartbeat("ch2");
      await flush();
      expect(fetchDurations()).toEqual([60]);
    });
  });
  // popup「目前觀看」只在真的還在追蹤時顯示：停看後 session 還
  // 留著（送出只歸零次數），靠最後心跳新鮮度與分頁存在判斷。
  describe("popup tracking channel display", () => {
    const BASE_TIME = new Date("2026-12-25T12:00:00.000Z").getTime();

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
    });

    async function heartbeat(channel: string): Promise<void> {
      await sendMessage({
        type: "HEARTBEAT",
        channel,
        timestamp: new Date().toISOString(),
      });
      await flush();
    }

    async function status(): Promise<StatusResponse> {
      return (await sendMessage({ type: "GET_STATUS" })) as StatusResponse;
    }

    function respondWith(body: HeartbeatSuccessResponse): void {
      fetchImpl = () =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }

    // 讀回應 body 比只看狀態碼多幾輪 microtask，多 flush 一次等整條鏈跑完
    async function submit(): Promise<void> {
      await fireAlarm();
      await flush();
    }

    async function startWatching(): Promise<void> {
      seedViewerA();
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();
      openTabs = [{ id: 1, url: "https://www.twitch.tv/ch1" }];
      await heartbeat("ch1");
    }

    it("keeps showing the channel right after submit, hides it once heartbeats go stale", async () => {
      await startWatching();
      expect(await status()).toEqual({
        isAuthenticated: true,
        currentChannel: "ch1",
        heartbeatCount: 1,
      });

      // 週期送出歸零次數但還在看：下一則心跳到之前不可閃成無
      await fireAlarm();
      await flush();
      expect(await status()).toEqual({
        isAuthenticated: true,
        currentChannel: "ch1",
        heartbeatCount: 0,
      });

      // 停看後心跳停送：90 秒邊界內仍顯示，超過就顯示無
      vi.setSystemTime(BASE_TIME + 90_000);
      expect((await status()).currentChannel).toBe("ch1");
      vi.setSystemTime(BASE_TIME + 90_001);
      expect(await status()).toEqual({
        isAuthenticated: true,
        currentChannel: null,
        heartbeatCount: 0,
      });
    });

    it("hides the channel immediately when every Twitch tab is closed", async () => {
      await startWatching();
      openTabs = [];
      const closed = await status();
      expect(closed.currentChannel).toBeNull();
      // 未送出的次數是真的，照回
      expect(closed.heartbeatCount).toBe(1);

      openTabs = [{ id: 2, url: "https://www.twitch.tv/ch1" }];
      expect((await status()).currentChannel).toBe("ch1");
    });

    it("hides the channel when watching stops before the next submit, keeping the count", async () => {
      await startWatching();
      vi.setSystemTime(BASE_TIME + 91_000);
      const stale = await status();
      expect(stale.currentChannel).toBeNull();
      expect(stale.heartbeatCount).toBe(1);
    });

    it("resumed heartbeat after submit refreshes the display", async () => {
      await startWatching();
      await fireAlarm();
      await flush();
      vi.setSystemTime(BASE_TIME + 80_000);
      await heartbeat("ch1");
      // 距第一則已 100 秒、距恢復那則 20 秒：仍在追蹤
      vi.setSystemTime(BASE_TIME + 100_000);
      const resumed = await status();
      expect(resumed.currentChannel).toBe("ch1");
      expect(resumed.heartbeatCount).toBe(1);
    });

    it("counted heartbeat refreshes the display", async () => {
      await startWatching();
      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      vi.setSystemTime(BASE_TIME + 100_000);
      const counted = await status();
      expect(counted.currentChannel).toBe("ch1");
      expect(counted.heartbeatCount).toBe(2);
    });

    it("does not claim tracking before login", async () => {
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();
      openTabs = [{ id: 1, url: "https://www.twitch.tv/ch1" }];
      await heartbeat("ch1");
      // 無法歸屬的 session 送出即丟棄，不顯示追蹤中
      expect(await status()).toEqual({
        isAuthenticated: false,
        currentChannel: null,
        heartbeatCount: 0,
      });
    });

    it("restores freshness across a service worker restart", async () => {
      await startWatching();
      // 同一 storage 重新載入模組，模擬 worker 被殺後被喚醒
      await importBackground();
      await flush();
      openTabs = [{ id: 1, url: "https://www.twitch.tv/ch1" }];
      vi.setSystemTime(BASE_TIME + 20_000);
      expect((await status()).currentChannel).toBe("ch1");
      vi.setSystemTime(BASE_TIME + 91_000);
      expect((await status()).currentChannel).toBeNull();
    });

    it("treats a stored session without the freshness field as stale", async () => {
      seedViewerA();
      store.set("bmadCurrentSession", {
        channel: "ch1",
        startTime: new Date(BASE_TIME).toISOString(),
        heartbeatCount: 2,
        viewerId: VIEWER_A,
      });
      fetchImpl = () => Promise.resolve({ ok: true, status: 200 });
      await importBackground();
      await flush();
      openTabs = [{ id: 1, url: "https://www.twitch.tv/ch1" }];
      const restored = await status();
      expect(restored.currentChannel).toBeNull();
      expect(restored.heartbeatCount).toBe(2);
    });

    it("clock rollback does not keep a stale channel fresh forever", async () => {
      await startWatching();
      vi.setSystemTime(BASE_TIME - 60 * 60 * 1000);
      expect((await status()).currentChannel).toBeNull();
    });

    // 暫停收集時後端回 200 但不記錄：popup 須標示，且跨 worker 重啟
    // 保留；恢復收集後的下一次上傳要清掉
    it("reports paused collection from the submit response until a segment is accepted", async () => {
      await startWatching();
      respondWith({ success: true, ignored: "paused" });
      await submit();
      expect(await status()).toEqual({
        isAuthenticated: true,
        currentChannel: "ch1",
        heartbeatCount: 0,
        notRecordedReason: "paused",
      });
      // 仍是 200：不留 pending、不重送
      expect(getPending()).toEqual([]);
      expect(fetchInits).toHaveLength(1);

      await importBackground();
      await flush();
      expect((await status()).notRecordedReason).toBe("paused");

      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      respondWith({ success: true });
      await submit();
      expect((await status()).currentChannel).toBe("ch1");
      expect((await status()).notRecordedReason).toBeUndefined();
    });

    // 切台時舊頻道的結果在新 session 建立後才回來，不可貼到新頻道
    it("reports an untracked channel without leaking it to the next channel", async () => {
      await startWatching();
      respondWith({ success: true, message: "Channel not tracked" });
      await submit();
      expect((await status()).notRecordedReason).toBe("channel-not-tracked");

      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      await heartbeat("ch2");
      await flush();
      expect(fetchInits).toHaveLength(2);
      const switched = await status();
      expect(switched.currentChannel).toBe("ch2");
      expect(switched.notRecordedReason).toBeUndefined();
    });

    it("does not tag another viewer's session with a late response", async () => {
      await startWatching();
      let resolveBody: (body: unknown) => void = () => undefined;
      fetchImpl = () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise((resolve) => {
              resolveBody = resolve;
            }),
        });
      await submit();
      expect(fetchInits).toHaveLength(1);
      await sendMessage({ type: "SYNC_TOKEN", token: makeJwt(VIEWER_B) });
      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      resolveBody({ success: true, ignored: "paused" } satisfies HeartbeatSuccessResponse);
      await flush();
      const other = await status();
      expect(other.currentChannel).toBe("ch1");
      expect(other.notRecordedReason).toBeUndefined();
    });

    // stale 只說明該區段過舊，不代表目前沒在記錄，也不代表已恢復
    it("keeps the last known reason when the response is stale", async () => {
      await startWatching();
      respondWith({ success: true, ignored: "paused" });
      await submit();
      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      respondWith({ success: true, ignored: "stale" });
      await submit();
      expect(fetchInits).toHaveLength(2);
      expect((await status()).notRecordedReason).toBe("paused");
    });

    // 顯示用的讀取/落盤失敗不可把已成功的提交變成 transient 重送
    it("treats a 200 as submitted even when the body or its persistence fails", async () => {
      await startWatching();
      fetchImpl = () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError("bad json")),
        });
      await submit();
      expect(getPending()).toEqual([]);
      expect(fetchInits).toHaveLength(1);

      vi.setSystemTime(BASE_TIME + 30_000);
      await heartbeat("ch1");
      failSetWhen = (items) => {
        const session = items.bmadCurrentSession as { notRecorded?: string } | undefined;
        return session?.notRecorded === "paused";
      };
      respondWith({ success: true, ignored: "paused" });
      await submit();
      expect(getPending()).toEqual([]);
      expect(fetchInits).toHaveLength(2);
    });
  });
});
