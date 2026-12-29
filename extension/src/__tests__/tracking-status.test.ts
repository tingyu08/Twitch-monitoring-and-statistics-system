import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isTrackingFresh,
  notRecordedReason,
  trackedChannel,
  trackedChannelNow,
  TRACKING_FRESH_MS,
} from "../background/tracking-status";

const NOW = new Date("2026-12-25T12:00:00.000Z").getTime();
const session = { channel: "ch1", viewerId: "viewer-a", lastHeartbeatAt: NOW };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isTrackingFresh", () => {
  it("accepts exactly the freshness window and rejects beyond it", () => {
    expect(isTrackingFresh(NOW, NOW + TRACKING_FRESH_MS)).toBe(true);
    expect(isTrackingFresh(NOW, NOW + TRACKING_FRESH_MS + 1)).toBe(false);
  });

  it("treats missing or non-finite values as stale", () => {
    expect(isTrackingFresh(undefined, NOW)).toBe(false);
    expect(isTrackingFresh(Number.NaN, NOW)).toBe(false);
    expect(isTrackingFresh(Number.POSITIVE_INFINITY, NOW)).toBe(false);
  });

  it("clock rollback beyond the window is stale, not fresh", () => {
    expect(isTrackingFresh(NOW, NOW - TRACKING_FRESH_MS - 1)).toBe(false);
  });
});

describe("trackedChannel", () => {
  it("requires a session, an owner, an open tab and fresh heartbeats", () => {
    expect(trackedChannel(session, NOW, true)).toBe("ch1");
    expect(trackedChannel(null, NOW, true)).toBeNull();
    expect(trackedChannel({ ...session, viewerId: null }, NOW, true)).toBeNull();
    expect(trackedChannel(session, NOW, false)).toBeNull();
    expect(trackedChannel(session, NOW + TRACKING_FRESH_MS + 1, true)).toBeNull();
  });
});

describe("notRecordedReason", () => {
  it("maps each 200 response shape to its recording state", () => {
    expect(notRecordedReason({ success: true })).toBeNull();
    expect(notRecordedReason({ success: true, ignored: "paused" })).toBe("paused");
    expect(notRecordedReason({ success: true, message: "Channel not tracked" })).toBe(
      "channel-not-tracked"
    );
  });

  it("does not guess from stale, deduped, unknown or malformed bodies", () => {
    expect(notRecordedReason({ success: true, ignored: "stale" })).toBeUndefined();
    expect(notRecordedReason({ success: true, deduped: true })).toBeUndefined();
    expect(notRecordedReason({ success: true, message: "something else" })).toBeUndefined();
    expect(notRecordedReason({ error: "x" })).toBeUndefined();
    expect(notRecordedReason(null)).toBeUndefined();
    expect(notRecordedReason("ok")).toBeUndefined();
  });
});

describe("trackedChannelNow", () => {
  it("falls back to freshness when the tab query fails", async () => {
    vi.stubGlobal("chrome", {
      tabs: { query: vi.fn(() => Promise.reject(new Error("query failed"))) },
    });
    await expect(trackedChannelNow(() => session)).resolves.toBeNull();
    // 上面以真實現在時間判斷，session 的心跳時刻已過期；
    // 改用當下時刻驗查詢失敗時仍顯示追蹤頻道。
    const fresh = { ...session, lastHeartbeatAt: Date.now() };
    await expect(trackedChannelNow(() => fresh)).resolves.toBe("ch1");
  });

  it("does not query tabs when the session is already stale", async () => {
    const query = vi.fn(() => Promise.resolve([{ id: 1 }]));
    vi.stubGlobal("chrome", { tabs: { query } });
    await expect(trackedChannelNow(() => session)).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("re-reads the session after the tab query", async () => {
    let current: typeof session | null = { ...session, lastHeartbeatAt: Date.now() };
    vi.stubGlobal("chrome", {
      tabs: {
        query: vi.fn(() => {
          // 查詢期間登出：不可回傳查詢前的舊頻道
          current = null;
          return Promise.resolve([{ id: 1 }]);
        }),
      },
    });
    await expect(trackedChannelNow(() => current)).resolves.toBeNull();
  });
});
