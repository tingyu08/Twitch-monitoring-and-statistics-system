import { scopedTable } from "../../../test-helpers/owner-scope";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { triggerFollowSyncAfterConsent, triggerFollowSyncForUser } from "../follow-sync.service";
import { twurpleHelixService } from "../twitch-helix.service";

// 登入到同意可能超過 access token 約 4 小時的壽命：同意後的同步必須
// 帶得出刷新所需資訊，抓取失敗也不可在 log 印成完成。

jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: { findFirst: jest.fn() },
    viewer: { findUnique: jest.fn() },
    userFollow: { findMany: jest.fn(), deleteMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../twitch-helix.service", () => ({
  twurpleHelixService: { getFollowedChannels: jest.fn(), getUsersByIds: jest.fn() },
}));
jest.mock("../summary-refresh-queue.service", () => ({
  scheduleLiveStatusRefresh: jest.fn(),
  scheduleSummaryRefresh: jest.fn(),
}));
jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((value: string) => value.replace("cipher:", "")),
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

const getFollowedChannels = twurpleHelixService.getFollowedChannels as jest.Mock;
const findToken = prisma.twitchToken.findFirst as jest.Mock;
const expiresAt = new Date("2026-01-01T00:00:00.000Z");

function loggedMessages(level: "info" | "warn"): string {
  return (logger[level] as jest.Mock).mock.calls
    .map((call: unknown[]) => String(call[1]))
    .join("\n");
}

describe("triggerFollowSyncAfterConsent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const ownToken = {
      id: "token-1",
      viewerId: "viewer-1",
      status: "active",
      accessToken: "cipher:access",
      refreshToken: "cipher:refresh",
      expiresAt,
    };
    // 他人的憑證排在前面：查詢少了 viewerId 條件就會拿到別人的
    findToken.mockImplementation(
      scopedTable([
        { ...ownToken, id: "token-others", viewerId: "viewer-2", accessToken: "cipher:others" },
        ownToken,
      ]).findFirst
    );
    getFollowedChannels.mockResolvedValue({ items: [], status: "complete" });
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({
      twitchUserId: "twitch-1",
      collectionPaused: false,
      consentedAt: new Date(),
      consentVersion: 2,
    });
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({ $queryRaw: jest.fn().mockResolvedValue([{ id: "viewer-1" }]) })
    );
  });

  it("帶本人的完整 token 資訊抓取，過期時才能自動刷新", async () => {
    await triggerFollowSyncAfterConsent("viewer-1");

    expect(getFollowedChannels).toHaveBeenCalledTimes(1);
    expect(getFollowedChannels).toHaveBeenCalledWith("twitch-1", undefined, {
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt,
      tokenId: "token-1",
    });
  });

  it("沒有 refresh token 時傳空字串（同 cron 版）", async () => {
    findToken.mockResolvedValue({
      id: "token-1",
      accessToken: "cipher:access",
      refreshToken: null,
      expiresAt: null,
    });

    await triggerFollowSyncAfterConsent("viewer-1");

    expect(getFollowedChannels).toHaveBeenCalledWith("twitch-1", undefined, {
      accessToken: "access",
      refreshToken: "",
      expiresAt: null,
      tokenId: "token-1",
    });
  });

  it("抓取失敗時記警告、不印完成，也不刪既有追蹤", async () => {
    getFollowedChannels.mockResolvedValue({ items: [], status: "error" });
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      { id: "uf-1", followedAt: new Date(), channel: { twitchChannelId: "b1" } },
    ]);

    await triggerFollowSyncAfterConsent("viewer-1");

    expect(loggedMessages("info")).not.toContain("追蹤同步完成");
    expect(loggedMessages("warn")).toContain("追蹤清單抓取失敗");
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ["complete", "✅ 追蹤同步完成: "],
    ["truncated", "✅ 追蹤同步完成（清單不完整"],
  ])("清單狀態 %s 照常印完成", async (status, expected) => {
    getFollowedChannels.mockResolvedValue({ items: [], status });

    await triggerFollowSyncAfterConsent("viewer-1");

    expect(loggedMessages("info")).toContain(expected);
  });

  it("沒有可用 token 時不抓取", async () => {
    findToken.mockResolvedValue(null);

    await triggerFollowSyncAfterConsent("viewer-1");

    expect(getFollowedChannels).not.toHaveBeenCalled();
  });

  it("讀取 token 失敗只記警告，不往外拋", async () => {
    findToken.mockRejectedValue(new Error("db down"));

    await expect(triggerFollowSyncAfterConsent("viewer-1")).resolves.toBeUndefined();
    expect(loggedMessages("warn")).toContain("同意後追蹤同步失敗");
  });

  it("登入版傳字串時直接用當下的 access token", async () => {
    await triggerFollowSyncForUser("viewer-1", "fresh-access");

    expect(getFollowedChannels).toHaveBeenCalledWith("twitch-1", "fresh-access");
  });
});
