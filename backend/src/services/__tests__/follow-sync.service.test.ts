import { prisma } from "../../db/prisma";
import { syncFollowsForOwner } from "../follow-sync.service";

// cron/登入兩份追蹤同步合併至 follow-sync.service 後的
// 統一行為（日期未變不寫、先讀 DB 再抓、匿名化即停、已寫入後拋錯仍排刷新）。

const mockTx = {
  $executeRaw: jest.fn().mockResolvedValue(1),
  // 資格檢查 FOR SHARE 預設合格
  $queryRaw: jest.fn().mockResolvedValue([{ id: "eligible" }]),
  streamer: { findMany: jest.fn().mockResolvedValue([]) },
  channel: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
};

jest.mock("../../db/prisma", () => ({
  prisma: {
    userFollow: { findMany: jest.fn(), deleteMany: jest.fn() },
    channel: { findMany: jest.fn() },
    streamer: { findMany: jest.fn(), update: jest.fn() },
    viewer: { findUnique: jest.fn() },
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockTx)),
  },
}));
jest.mock("../twitch-helix.service", () => ({
  twurpleHelixService: { getUsersByIds: jest.fn().mockResolvedValue([]) },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

const follow = (broadcasterId: string, followedAt: Date) => ({
  broadcasterId,
  broadcasterLogin: `login-${broadcasterId}`,
  broadcasterName: `Login ${broadcasterId}`,
  followedAt,
});

const channelRow = (twitchChannelId: string) => ({
  id: `channel-${twitchChannelId}`,
  twitchChannelId,
  isMonitored: true,
  streamerId: `streamer-${twitchChannelId}`,
});

function insertUserFollowCalls(): Array<{ strings: string[]; values: unknown[] }> {
  return mockTx.$executeRaw.mock.calls
    .map(([sql]: [{ strings: string[]; values: unknown[] }]) => sql)
    .filter((sql) => sql.strings.join("?").includes("INSERT INTO user_follows"));
}

describe("syncFollowsForOwner", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTx.$executeRaw.mockResolvedValue(1);
    mockTx.$queryRaw.mockResolvedValue([{ id: "eligible" }]);
    mockTx.streamer.findMany.mockResolvedValue([]);
    mockTx.channel.findMany.mockResolvedValue([]);
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => cb(mockTx)
    );
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({
      collectionPaused: false,
      consentedAt: new Date(),
      consentVersion: 2,
    });
  });

  it("skips upsert when followedAt is unchanged and updates when it changed", async () => {
    const sameDate = new Date("2026-03-11T00:00:00.000Z");
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      { id: "uf1", followedAt: sameDate, channel: { twitchChannelId: "b1" } },
      {
        id: "uf2",
        followedAt: new Date("2026-01-01T00:00:00.000Z"),
        channel: { twitchChannelId: "b2" },
      },
    ]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("b1"), channelRow("b2")]);
    const onFollowsWritten = jest.fn();

    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date(sameDate)), follow("b2", sameDate)],
        status: "complete" as const,
      }),
      onFollowsWritten,
    });

    const inserts = insertUserFollowCalls();
    expect(inserts).toHaveLength(1);
    // 只有日期有變的 b2 被寫入，b1 不進 upsert
    expect(inserts[0]!.values).toContain("channel-b2");
    expect(inserts[0]!.values).not.toContain("channel-b1");
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(result.ownerIneligible).toBe(false);
    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
  });

  it("reads existing follows from DB before fetching from Twitch (OJ order)", async () => {
    const order: string[] = [];
    (prisma.userFollow.findMany as jest.Mock).mockImplementation(async () => {
      order.push("db");
      return [];
    });

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => {
        order.push("fetch");
        return { items: [], status: "complete" as const };
      },
      onFollowsWritten: jest.fn(),
    });

    expect(order).toEqual(["db", "fetch"]);
  });

  it("stops without creating channels, deleting, or queueing refresh when owner is anonymized", async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      {
        id: "uf-old",
        followedAt: new Date("2026-01-01T00:00:00.000Z"),
        channel: { twitchChannelId: "old-channel" },
      },
    ]);
    // 資格檢查查不到合格擁有者（已匿名化）；b1 是新頻道，原本會建頻道
    mockTx.$queryRaw.mockResolvedValue([]);
    const onFollowsWritten = jest.fn();

    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date("2026-03-11T00:00:00.000Z"))],
        status: "complete" as const,
      }),
      onFollowsWritten,
    });

    expect(result.ownerIneligible).toBe(true);
    // 不建 streamer/頻道、不寫追蹤（頻道交易內先鎖資格就停）
    expect(mockTx.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(onFollowsWritten).not.toHaveBeenCalled();
    // 匿名化在頻道交易就停，尾段資格複查不得再開交易
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("checks anonymization before list completeness (incomplete list, no writes)", async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      {
        id: "uf-old",
        followedAt: new Date("2026-01-01T00:00:00.000Z"),
        channel: { twitchChannelId: "old-channel" },
      },
    ]);
    mockTx.$queryRaw.mockResolvedValue([]);
    const onFollowsWritten = jest.fn();

    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({ items: [], status: "error" as const }),
      onFollowsWritten,
    });

    expect(result.ownerIneligible).toBe(true);
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(onFollowsWritten).not.toHaveBeenCalled();
  });

  it("still queues summary refresh when a later chunk throws after writes", async () => {
    const items = Array.from({ length: 201 }, (_, i) =>
      follow(`b${i}`, new Date("2026-03-11T00:00:00.000Z"))
    );
    (prisma.channel.findMany as jest.Mock)
      .mockImplementationOnce(async ({ where }: { where: { twitchChannelId: { in: string[] } } }) =>
        where.twitchChannelId.in.map(channelRow)
      )
      .mockRejectedValueOnce(new Error("db down on second chunk"));
    const onFollowsWritten = jest.fn();

    await expect(
      syncFollowsForOwner({
        ownerId: "viewer-1",
        ownerType: "viewer",
        twitchUserId: "twitch-1",
        fetchFollows: async () => ({ items, status: "complete" as const }),
        onFollowsWritten,
      })
    ).rejects.toThrow("db down on second chunk");

    // 第一塊已寫入追蹤，拋錯後仍要排摘要刷新
    expect(insertUserFollowCalls().length).toBeGreaterThan(0);
    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
  });

  it("updates channelUrl on channel conflict (cron behavior wins)", async () => {
    mockTx.streamer.findMany.mockResolvedValue([{ id: "s-b1", twitchUserId: "b1" }]);
    mockTx.channel.findMany.mockResolvedValue([channelRow("b1")]);

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date("2026-03-11T00:00:00.000Z"))],
        status: "complete" as const,
      }),
      onFollowsWritten: jest.fn(),
    });

    const channelInsert = mockTx.$executeRaw.mock.calls
      .map(([sql]: [{ strings: string[] }]) => sql.strings.join("?"))
      .find((text: string) => text.includes("INSERT INTO channels"));
    expect(channelInsert).toContain('"channelUrl" = excluded."channelUrl"');
  });

  // 追蹤沒變的同步不排摘要刷新
  it("does not queue summary refresh when follows are unchanged (VY)", async () => {
    const sameDate = new Date("2026-03-11T00:00:00.000Z");
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      { id: "uf1", followedAt: sameDate, channel: { twitchChannelId: "b1" } },
    ]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("b1")]);
    const onFollowsWritten = jest.fn();

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date(sameDate))],
        status: "complete" as const,
      }),
      onFollowsWritten,
    });

    expect(insertUserFollowCalls()).toHaveLength(0);
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(onFollowsWritten).not.toHaveBeenCalled();
  });

  // forceSummaryRefresh 是兜底（刷新失敗/當機遺失後定期強制補排）
  it("queues summary refresh when forced even without changes (VY)", async () => {
    const onFollowsWritten = jest.fn();

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({ items: [], status: "complete" as const }),
      onFollowsWritten,
      forceSummaryRefresh: true,
    });

    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
  });

  // upsert 回 0 筆（retry 被 IS DISTINCT guard 擋下、第一次已
  // commit）仍算嘗試寫入，必須排刷新
  it("queues summary refresh when upsert affects 0 rows (VY)", async () => {
    mockTx.$executeRaw.mockResolvedValue(0);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("b1")]);
    const onFollowsWritten = jest.fn();

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date("2026-03-11T00:00:00.000Z"))],
        status: "complete" as const,
      }),
      onFollowsWritten,
    });

    expect(insertUserFollowCalls()).toHaveLength(1);
    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
  });

  // 清單不完整且無寫入時不排刷新
  it("does not queue summary refresh on incomplete list without writes (VY)", async () => {
    const onFollowsWritten = jest.fn();

    await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({ items: [], status: "error" as const }),
      onFollowsWritten,
    });

    expect(onFollowsWritten).not.toHaveBeenCalled();
  });

  // 查詢次數防線——追蹤沒變時 DB 查詢數不隨追蹤數
  // 成長（分塊 200 內恆定），且零寫入。N+1 退化會讓這支紅。
  it("keeps query count constant for unchanged follows as N grows", async () => {
    const sameDate = new Date("2026-03-11T00:00:00.000Z");

    async function runWithN(n: number): Promise<number> {
      jest.clearAllMocks();
      mockTx.$executeRaw.mockResolvedValue(1);
      mockTx.$queryRaw.mockResolvedValue([{ id: "eligible" }]);
      mockTx.streamer.findMany.mockResolvedValue([]);
      mockTx.channel.findMany.mockResolvedValue([]);
      (prisma.$transaction as jest.Mock).mockImplementation(
        async (cb: (tx: unknown) => Promise<unknown>) => cb(mockTx)
      );
      const ids = Array.from({ length: n }, (_, i) => `b${i}`);
      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue(
        ids.map((id) => ({
          id: `uf-${id}`,
          followedAt: sameDate,
          channel: { twitchChannelId: id },
        }))
      );
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(ids.map(channelRow));
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue(
        ids.map((id) => ({ id: `streamer-${id}`, twitchUserId: id, avatarUrl: "https://x/y.png" }))
      );
      (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });

      await syncFollowsForOwner({
        ownerId: "viewer-1",
        ownerType: "viewer",
        twitchUserId: "twitch-1",
        fetchFollows: async () => ({
          items: ids.map((id) => follow(id, new Date(sameDate))),
          status: "complete" as const,
        }),
        onFollowsWritten: jest.fn(),
      });

      expect(mockTx.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
      return (
        (prisma.userFollow.findMany as jest.Mock).mock.calls.length +
        (prisma.channel.findMany as jest.Mock).mock.calls.length +
        (prisma.streamer.findMany as jest.Mock).mock.calls.length +
        (prisma.$transaction as jest.Mock).mock.calls.length
      );
    }

    const small = await runWithN(2);
    const large = await runWithN(40);
    expect(large).toBe(small);
  });

  // 追蹤 upsert 第 1 批成功、第 2 批才匿名化時，
  // 已寫入筆數照樣回報、停止後續且不刪除不排刷新
  it("keeps followsCreated from earlier batches when a later batch finds owner ineligible (XQ)", async () => {
    const items = Array.from({ length: 150 }, (_, i) =>
      follow(`b${i}`, new Date("2026-03-11T00:00:00.000Z"))
    );
    (prisma.channel.findMany as jest.Mock).mockImplementation(
      async ({ where }: { where: { twitchChannelId: { in: string[] } } }) =>
        where.twitchChannelId.in.map(channelRow)
    );
    mockTx.$executeRaw.mockResolvedValue(100);
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: "eligible" }]).mockResolvedValueOnce([]);
    const onFollowsWritten = jest.fn();

    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({ items, status: "complete" as const }),
      onFollowsWritten,
    });

    expect(result.ownerIneligible).toBe(true);
    expect(result.followsCreated).toBe(100);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.channel.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(onFollowsWritten).not.toHaveBeenCalled();
  });

  // force 模式首讀 DB 失敗也要先排刷新再拋錯（loadExistingFollowMap
  // 必須留在外層 try 內）
  it("queues forced refresh then rethrows when the initial DB read fails (XQ)", async () => {
    (prisma.userFollow.findMany as jest.Mock).mockRejectedValue(new Error("db down"));
    const fetchFollows = jest.fn();
    const onFollowsWritten = jest.fn();

    await expect(
      syncFollowsForOwner({
        ownerId: "viewer-1",
        ownerType: "viewer",
        twitchUserId: "twitch-1",
        fetchFollows,
        onFollowsWritten,
        forceSummaryRefresh: true,
      })
    ).rejects.toThrow("db down");

    expect(fetchFollows).not.toHaveBeenCalled();
    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
  });

  // 單批追蹤 INSERT 失敗被吞錯（warn），不拋錯且仍排刷新
  it("swallows a follow upsert batch failure and still queues refresh (XQ)", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("b1")]);
    mockTx.$executeRaw.mockRejectedValue(new Error("insert failed"));
    const onFollowsWritten = jest.fn();

    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows: async () => ({
        items: [follow("b1", new Date("2026-03-11T00:00:00.000Z"))],
        status: "complete" as const,
      }),
      onFollowsWritten,
    });

    expect(result.followsCreated).toBe(0);
    expect(result.ownerIneligible).toBe(false);
    // 整批失敗計入 writeFailures，呼叫端不可假成功
    expect(result.writeFailures).toBe(1);
    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
  });

  // 頻道交易拋錯時已標記 wrote，拋錯前仍排刷新
  it("queues refresh then rethrows when the channel transaction fails (XQ)", async () => {
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("channel tx failed"));
    const onFollowsWritten = jest.fn();

    await expect(
      syncFollowsForOwner({
        ownerId: "viewer-1",
        ownerType: "viewer",
        twitchUserId: "twitch-1",
        fetchFollows: async () => ({
          items: [follow("b1", new Date("2026-03-11T00:00:00.000Z"))],
          status: "complete" as const,
        }),
        onFollowsWritten,
      })
    ).rejects.toThrow("channel tx failed");

    expect(onFollowsWritten).toHaveBeenCalledTimes(1);
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
  });

  it("AEX #29: collectionPaused 略過同步，不抓 Twitch、不刪既有追蹤", async () => {
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({
      collectionPaused: true,
      consentedAt: new Date(),
      consentVersion: 2,
    });
    const fetchFollows = jest.fn();
    const onFollowsWritten = jest.fn();
    const result = await syncFollowsForOwner({
      ownerId: "viewer-1",
      ownerType: "viewer",
      twitchUserId: "twitch-1",
      fetchFollows,
      onFollowsWritten,
    });
    expect(result.collectionPaused).toBe(true);
    expect(fetchFollows).not.toHaveBeenCalled();
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    expect(onFollowsWritten).not.toHaveBeenCalled();
  });
});
