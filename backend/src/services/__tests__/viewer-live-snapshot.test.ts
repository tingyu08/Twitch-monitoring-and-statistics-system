/**
 * AEK（rescore-2 #12）：直播快照疊加語意
 */
jest.mock("../../db/prisma", () => ({
  prisma: { channel: { findMany: jest.fn() } },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(1) },
  CacheTTL: { SHORT: 30, MEDIUM: 180 },
  getAdaptiveTTL: (ttl: number) => ttl,
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import {
  applyLiveSnapshot,
  invalidateLiveChannelsSnapshot,
  overlayLiveSnapshot,
} from "../viewer-live-snapshot.service";
import type { FollowedChannel } from "../../modules/viewer/viewer.types";

function channel(overrides: Partial<FollowedChannel> = {}): FollowedChannel {
  return {
    id: "c1",
    channelName: "demo",
    displayName: "Demo",
    avatarUrl: "",
    category: "Old Game",
    isLive: true,
    viewerCount: 123,
    streamStartedAt: "2026-12-26T00:00:00.000Z",
    followedAt: null,
    tags: [],
    lastWatched: null,
    totalWatchMinutes: 0,
    messageCount: 0,
    isExternal: false,
    ...overrides,
  };
}

describe("overlayLiveSnapshot (AEK)", () => {
  it("overlays live fields from the snapshot", () => {
    const [result] = overlayLiveSnapshot(
      [channel({ isLive: false, viewerCount: 0, streamStartedAt: null })],
      [
        {
          channelId: "c1",
          viewerCount: 999,
          streamStartedAt: "2026-12-26T10:00:00.000Z",
          category: "New Game",
        },
      ]
    );
    expect(result.isLive).toBe(true);
    expect(result.viewerCount).toBe(999);
    expect(result.streamStartedAt).toBe("2026-12-26T10:00:00.000Z");
    expect(result.category).toBe("New Game");
  });

  it("marks channels absent from the snapshot offline, keeping cached category", () => {
    const [result] = overlayLiveSnapshot([channel()], []);
    expect(result.isLive).toBe(false);
    expect(result.viewerCount).toBe(0);
    expect(result.streamStartedAt).toBeNull();
    expect(result.category).toBe("Old Game");
  });

  it("keeps cached values for external channels absent from the snapshot", () => {
    const external = channel({ isExternal: true });
    const [result] = overlayLiveSnapshot([external], []);
    expect(result).toBe(external);
  });

  it("does not mutate the cached list entries", () => {
    const cached = channel();
    overlayLiveSnapshot([cached], []);
    expect(cached.isLive).toBe(true);
    expect(cached.viewerCount).toBe(123);
  });
});

describe("applyLiveSnapshot / invalidateLiveChannelsSnapshot (AEK)", () => {
  it("falls back to cached live fields when the snapshot query fails", async () => {
    const { prisma } = jest.requireMock("../../db/prisma") as {
      prisma: { channel: { findMany: jest.Mock } };
    };
    prisma.channel.findMany.mockRejectedValueOnce(new Error("db down"));
    const cached = [channel()];
    // getOrSetWithOptionalTags 無 mock 時走 cacheManager.getOrSet；
    // 本 mock 未提供，applyLiveSnapshot 應吞錯回原清單
    const result = await applyLiveSnapshot(cached);
    expect(result).toBe(cached);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("invalidates only the snapshot tag", async () => {
    await invalidateLiveChannelsSnapshot();
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channels:live-snapshot");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:channels");
  });
});
