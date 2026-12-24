/**
 * Background service worker tests (Round 3, stage Q: H3 + M2).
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

// 第 6 輪審查 DT：改用 README 列出的正式網域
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
type FetchResponse = { ok: boolean; status: number };

let store: Map<string, unknown>;
let messageListener: MessageListener | null;
let alarmListener: AlarmListener | null;
let startupListener: StartupListener | null;
let installedListener: InstalledListener | null;
let openTabs: Array<{ id?: number; url: string; discarded?: boolean; status?: string }>;
// 第 6 輪審查 ES：有「本 runtime」存活 content script（會回應 ping）的分頁
let liveTabs: Set<number>;
let alarms: Map<string, { name: string }>;
let deferredGets: Array<{ snapshot: Record<string, unknown>; resolve: () => void }>;
let deferNextGet: boolean;
let fetchImpl: ((url: string) => Promise<FetchResponse>) | null;
// 第 6 輪審查 LE：記錄 fetch init 以斷言逾時 signal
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
          for (const [key, value] of Object.entries(items)) {
            store.set(key, structuredClone(value));
          }
          return Promise.resolve();
        }),
        remove: vi.fn((keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
          return Promise.resolve();
        }),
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
      // 第 6 輪審查 ES：只有存活實例會回應 ping；否則同 Chrome 以「無接收端」reject
      sendMessage: vi.fn((tabId: number, message: { type?: string }) =>
        liveTabs.has(tabId) && message.type === "BMAD_CONTENT_PING"
          ? Promise.resolve({ alive: true })
          : Promise.reject(new Error("Receiving end does not exist."))
      ),
    },
    scripting: {
      // 第 6 輪審查 ES：注入成功後新 content script 會回應 ping
      executeScript: vi.fn((injection: { target: { tabId: number } }) => {
        const tabId = injection.target.tabId;
        if (tabId === 13) return Promise.reject(new Error("Cannot access contents of the page"));
        liveTabs.add(tabId);
        return Promise.resolve([]);
      }),
    },
    alarms: {
      get: vi.fn((name: string) => Promise.resolve(alarms.get(name))),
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
    messageListener(message, { url: senderUrl } as chrome.runtime.MessageSender, (response) =>
      resolve(response)
    );
  });
}

async function fireAlarm(): Promise<void> {
  if (!alarmListener) throw new Error("no alarm listener registered");
  await alarmListener({ name: "bmad-submit-session", scheduledTime: Date.now() });
}

function resolveDeferredGets(): void {
  const queued = deferredGets;
  deferredGets = [];
  for (const entry of queued) entry.resolve();
}

// 第 6 輪審查 EP/ES：實際注入 content script 檔案的呼叫
function fileInjections(): Array<{ target: { tabId: number }; files?: string[] }> {
  return vi
    .mocked(chrome.scripting.executeScript)
    .mock.calls.map(([injection]) => injection as { target: { tabId: number }; files?: string[] })
    .filter((injection) => injection.files !== undefined);
}

/** Yield to the microtask queue only (safe under fake timers). */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) {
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

    // 第 6 輪審查 DT：未列於 README 的 ...-system.vercel.app 不是可信 dashboard 來源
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
      sendMessage({ type: "HEARTBEAT", channel: "ch2", timestamp: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(8000);
      await flush();

      let pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].channel).toBe("ch1");
      expect(pending[0].pendingAttempts).toBe(0);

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
      // 第 6 輪審查 LE：心跳 fetch 帶逾時 signal，半開連線不會永遠卡住
      expect(fetchInits.length).toBeGreaterThan(0);
      expect(fetchInits.every((init) => init?.signal instanceof AbortSignal)).toBe(true);
    });

    // 第 6 輪審查 LJ：fetch reject（LE 逾時 TimeoutError）走 transient，session 留 pending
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
      expect(pending[0].channel).toBe("timeout-ch");
      expect(pending[0].pendingAttempts).toBe(1);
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
      sendMessage({ type: "HEARTBEAT", channel: "live2", timestamp: new Date().toISOString() });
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
      sendMessage({ type: "HEARTBEAT", channel: "ch2", timestamp: new Date().toISOString() });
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

  describe("review-r4-AC: pending cap and heartbeat gap", () => {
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
        expect(pending[0].pendingAttempts).toBe(1);
      });

      // Instance 1's loop finally finishes; its merge must not duplicate.
      resolveFetchA({ ok: false, status: 500 });
      await alarmPromise;
      await flush();
      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].channel).toBe("old");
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

  // 第 6 輪審查 CL：null 章 / 舊章的 session 在登入後同頻道持續觀看時要重新開段。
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
      body: { duration: number; sentAt?: string; timestamp?: string };
    }> {
      const calls = vi.mocked(fetch).mock.calls as unknown as Array<[string, RequestInit]>;
      return calls
        .filter(([url]) => url.endsWith("/api/extension/heartbeat"))
        .map(([, init]) => ({
          auth: (init.headers as Record<string, string>).Authorization,
          body: JSON.parse(init.body as string) as {
            duration: number;
            sentAt?: string;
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
      expect(submitted[0].auth).toBe(`Bearer ${tokenA}`);
      expect(submitted[0].body.duration).toBe(60);
      // 第 6 輪審查 EW：body 帶 sentAt（送出當下時間，後端校正時鐘誤差）
      expect(submitted[0].body.sentAt).toBeDefined();
      expect(Number.isNaN(new Date(submitted[0].body.sentAt as string).getTime())).toBe(false);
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
      expect(submitted[0].auth).toBe(`Bearer ${tokenA}`);
      expect(submitted[0].body.duration).toBe(30);
    });
  });

  // 第 6 輪審查 DA：更新/重載後重新注入已開分頁，否則舊分頁無聲停止記錄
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
      // 第 6 輪審查 EP：模組載入與 onInstalled 兩次掃描，每個分頁仍只注入一次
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
      // 第 6 輪審查 ES：注入失敗會清掉佔位，onInstalled 那一輪仍會重試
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

  // 第 6 輪審查 EP：停用再啟用不觸發 onInstalled，模組載入時補注入失效分頁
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

    // 第 6 輪審查 ES：舊 orphan 留下的 globalThis 標記不再影響判斷，只看 ping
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
});
