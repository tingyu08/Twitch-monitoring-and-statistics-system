const mockGetOrSetWithTags = jest.fn();
const mockDelete = jest.fn();

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: (...args: unknown[]) => mockGetOrSetWithTags(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    viewer: { findUnique: jest.fn() },
  },
}));

import {
  getViewerAuthSnapshotById,
  getViewerAuthSnapshotByTwitchUserId,
  getViewerTokenVersion,
  getViewerTokenVersionCacheKey,
  invalidateViewerAuthSnapshot,
  refreshViewerAuthSnapshot,
  ViewerAuthSnapshot,
} from "../viewer-auth-snapshot.service";
import { prisma } from "../../db/prisma";

const mockFindUnique = prisma.viewer.findUnique as jest.Mock;

const mockSnapshot: ViewerAuthSnapshot = {
  id: "viewer1",
  twitchUserId: "twitch-123",
  tokenVersion: 1,
  consentedAt: new Date("2025-01-01"),
  consentVersion: 1,
  isAnonymized: false,
  collectionPaused: false,
  privacyConsent: { collectDailyWatchTime: true },
};

const snapshotSelect = {
  id: true,
  twitchUserId: true,
  tokenVersion: true,
  consentedAt: true,
  consentVersion: true,
  isAnonymized: true,
  collectionPaused: true,
  // 漏選時擴充功能心跳無從得知每日觀看時數已關，會照回成功
  privacyConsent: { select: { collectDailyWatchTime: true } },
};

describe("viewer-auth-snapshot.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("getViewerAuthSnapshotById", () => {
    it("只用本機快取回傳 snapshot，不交叉寫入 by-twitch key", async () => {
      mockGetOrSetWithTags.mockResolvedValue(mockSnapshot);

      const result = await getViewerAuthSnapshotById("viewer1");

      expect(result).toEqual(mockSnapshot);
      expect(mockGetOrSetWithTags).toHaveBeenCalledTimes(1);
      expect(mockGetOrSetWithTags).toHaveBeenCalledWith(
        "viewer-auth:id:viewer1",
        expect.any(Function),
        expect.any(Number),
        expect.arrayContaining(["viewer:viewer1", "viewer-auth-snapshot"]),
        { localOnly: true }
      );
    });

    it("找不到時應回傳 null", async () => {
      mockGetOrSetWithTags.mockResolvedValue(null);

      await expect(getViewerAuthSnapshotById("nonexistent")).resolves.toBeNull();
    });

    it("快取 miss 時應使用 viewerId 向 DB 查詢", async () => {
      mockFindUnique.mockResolvedValue(mockSnapshot);
      mockGetOrSetWithTags.mockImplementationOnce(async (_key, factory: () => Promise<unknown>) =>
        factory()
      );

      const result = await getViewerAuthSnapshotById("viewer1");

      expect(result).toEqual(mockSnapshot);
      expect(mockFindUnique).toHaveBeenCalledWith({
        where: { id: "viewer1" },
        select: snapshotSelect,
      });
    });
  });

  describe("getViewerAuthSnapshotByTwitchUserId", () => {
    it("只用本機快取以 twitch key 查詢，不交叉寫入 by-id key", async () => {
      mockGetOrSetWithTags.mockResolvedValue(mockSnapshot);

      const result = await getViewerAuthSnapshotByTwitchUserId("twitch-123");

      expect(result).toEqual(mockSnapshot);
      expect(mockGetOrSetWithTags).toHaveBeenCalledTimes(1);
      expect(mockGetOrSetWithTags).toHaveBeenCalledWith(
        "viewer-auth:twitch:twitch-123",
        expect.any(Function),
        expect.any(Number),
        expect.arrayContaining(["viewer-auth-snapshot"]),
        { localOnly: true }
      );
    });

    it("找不到時應回傳 null", async () => {
      mockGetOrSetWithTags.mockResolvedValue(null);

      await expect(getViewerAuthSnapshotByTwitchUserId("unknown-twitch")).resolves.toBeNull();
    });

    it("快取 miss 時應使用 twitchUserId 向 DB 查詢", async () => {
      mockFindUnique.mockResolvedValue(mockSnapshot);
      mockGetOrSetWithTags.mockImplementationOnce(async (_key, factory: () => Promise<unknown>) =>
        factory()
      );

      const result = await getViewerAuthSnapshotByTwitchUserId("twitch-123");

      expect(result).toEqual(mockSnapshot);
      expect(mockFindUnique).toHaveBeenCalledWith({
        where: { twitchUserId: "twitch-123" },
        select: snapshotSelect,
      });
    });
  });

  describe("getViewerTokenVersion", () => {
    it("直接查 DB tokenVersion 並只用本機快取 60 秒", async () => {
      mockFindUnique.mockResolvedValue({ tokenVersion: 7 });
      mockGetOrSetWithTags.mockImplementationOnce(async (_key, factory: () => Promise<unknown>) =>
        factory()
      );

      await expect(getViewerTokenVersion("viewer1")).resolves.toBe(7);

      expect(mockGetOrSetWithTags).toHaveBeenCalledWith(
        "auth:viewer:viewer1:token_version",
        expect.any(Function),
        60,
        ["viewer:viewer1", "auth:token-version"],
        { localOnly: true }
      );
      expect(mockFindUnique).toHaveBeenCalledWith({
        where: { id: "viewer1" },
        select: { tokenVersion: true },
      });
    });

    it("viewer 不存在時回傳 null", async () => {
      mockFindUnique.mockResolvedValue(null);
      mockGetOrSetWithTags.mockImplementationOnce(async (_key, factory: () => Promise<unknown>) =>
        factory()
      );

      await expect(getViewerTokenVersion("missing")).resolves.toBeNull();
    });
  });

  describe("invalidateViewerAuthSnapshot", () => {
    it("只傳 viewerId 時應刪除 by-id 與 tokenVersion 的快取", () => {
      invalidateViewerAuthSnapshot("viewer1");

      expect(mockDelete).toHaveBeenCalledTimes(2);
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:id:viewer1");
      expect(mockDelete).toHaveBeenCalledWith("auth:viewer:viewer1:token_version");
    });

    it("只傳 twitchUserId 時應只刪除 by-twitch-id 的快取", () => {
      invalidateViewerAuthSnapshot(undefined, "twitch-123");

      expect(mockDelete).toHaveBeenCalledTimes(1);
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:twitch:twitch-123");
    });

    it("兩個 id 都傳入時應同時刪除三個快取 key", () => {
      invalidateViewerAuthSnapshot("viewer1", "twitch-123");

      expect(mockDelete).toHaveBeenCalledTimes(3);
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:id:viewer1");
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:twitch:twitch-123");
      expect(mockDelete).toHaveBeenCalledWith(getViewerTokenVersionCacheKey("viewer1"));
    });

    it("不傳任何參數時不應呼叫 delete", () => {
      invalidateViewerAuthSnapshot();

      expect(mockDelete).not.toHaveBeenCalled();
    });
  });

  describe("refreshViewerAuthSnapshot", () => {
    it("同步刪除 by-id、numeric 與所有 twitch key，不再讀 DB 寫回 snapshot", () => {
      refreshViewerAuthSnapshot("viewer1", ["twitch-123", "DELETED_USER_12345678"]);

      expect(mockFindUnique).not.toHaveBeenCalled();
      expect(mockDelete).toHaveBeenCalledTimes(4);
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:id:viewer1");
      expect(mockDelete).toHaveBeenCalledWith("auth:viewer:viewer1:token_version");
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:twitch:twitch-123");
      expect(mockDelete).toHaveBeenCalledWith("viewer-auth:twitch:DELETED_USER_12345678");
    });

    it("重複或空的 twitchUserId 只刪一次", () => {
      refreshViewerAuthSnapshot("viewer1", ["twitch-123", "twitch-123", ""]);

      expect(mockDelete).toHaveBeenCalledTimes(3);
    });
  });

  describe("getViewerTokenVersionCacheKey", () => {
    it("應回傳 auth middleware 使用的 tokenVersion 快取 key", () => {
      expect(getViewerTokenVersionCacheKey("viewer1")).toBe("auth:viewer:viewer1:token_version");
    });
  });
});
