/**
 * 追蹤同步寫入的真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，follow-sync 的 raw INSERT ... ON CONFLICT
 * （streamers / channels / user_follows 三條）與刪除差異都驗不到語意：
 * 衝突目標寫錯、followedAt 更新條件寫反、刪除範圍漏掉 owner 限定，
 * mock 測試都會全綠。這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設
 * postgres:17 service），在獨立 schema 重放 migrations 建表，走公開
 * 入口 syncFollowsForOwner；Helix profile 抓取 mock 掉（非本批目標）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("follow_sync_pg")
);

jest.mock("../twitch-helix.service", () => ({
  twurpleHelixService: {
    getUsersByIds: jest.fn(async (ids: string[]) =>
      ids.map((id) => ({
        id,
        login: id,
        displayName: `Display ${id}`,
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: `https://example.com/${id}.png`,
        offlineImageUrl: "",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
      }))
    ),
    getFollowedChannels: jest.fn(async () => ({ items: [], status: "complete" })),
  },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { syncFollowsForOwner } from "../follow-sync.service";
import { twurpleHelixService } from "../twitch-helix.service";
import { AccountType } from "../../types/db-values";
import type { FollowedChannel, FollowedChannelsStatus } from "../twitch-helix.service";

const pg = createPgTestDb("follow_sync_pg");

const OWNER_ID = "viewer-follow-sync-pg";
const OTHER_OWNER_ID = "viewer-follow-sync-other-pg";

function follow(broadcasterId: string, followedAt: string): FollowedChannel {
  return {
    broadcasterId,
    broadcasterLogin: `login-${broadcasterId}`,
    broadcasterName: `Name ${broadcasterId}`,
    followedAt: new Date(followedAt),
  };
}

// mock 只回測試用到的欄位，型別以實際回傳形狀宣告（不假裝完整 TwitchUser）。
const getUsersByIdsMock = twurpleHelixService.getUsersByIds as unknown as jest.MockedFunction<
  (ids: string[]) => Promise<Array<{ id: string; displayName: string; profileImageUrl: string }>>
>;

async function sync(
  items: FollowedChannel[],
  status: FollowedChannelsStatus = "complete",
  ownerId = OWNER_ID,
  options: {
    ownerType?: typeof AccountType.VIEWER | typeof AccountType.STREAMER;
    // 在 loadExistingFollowMap 之後、寫入之前執行（模擬抓清單期間的並行寫入）
    onFetch?: () => Promise<void>;
  } = {}
): Promise<{ result: Awaited<ReturnType<typeof syncFollowsForOwner>>; wroteCalls: number }> {
  let wroteCalls = 0;
  const result = await syncFollowsForOwner({
    ownerId,
    ownerType: options.ownerType ?? AccountType.VIEWER,
    twitchUserId: `twitch-${ownerId}`,
    fetchFollows: async () => {
      await options.onFetch?.();
      return { items, status };
    },
    onFollowsWritten: () => {
      wroteCalls += 1;
    },
  });
  return { result, wroteCalls };
}

interface FollowRow {
  id: string;
  userId: string;
  twitchChannelId: string;
  followedAt: Date;
}

async function followRows(ownerId = OWNER_ID): Promise<FollowRow[]> {
  const rows = await prisma.userFollow.findMany({
    where: { userId: ownerId },
    select: {
      id: true,
      userId: true,
      followedAt: true,
      channel: { select: { twitchChannelId: true } },
    },
    orderBy: { channel: { twitchChannelId: "asc" } },
  });
  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    twitchChannelId: row.channel.twitchChannelId,
    followedAt: row.followedAt,
  }));
}

async function seedChannel(
  twitchChannelId: string,
  options: { isMonitored?: boolean; withStreamer?: boolean } = {}
): Promise<string> {
  const channelId = `channel-${twitchChannelId}`;
  let streamerId: string | null = null;
  if (options.withStreamer) {
    streamerId = `streamer-${twitchChannelId}`;
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
       VALUES ($1, $2, $3, 'https://example.com/seed.png', CURRENT_TIMESTAMP)`,
      [streamerId, twitchChannelId, `Seed ${twitchChannelId}`]
    );
  }
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId",
                           source, "isMonitored", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, 'external', $6, CURRENT_TIMESTAMP)`,
    [
      channelId,
      twitchChannelId,
      `login-${twitchChannelId}`,
      `https://www.twitch.tv/login-${twitchChannelId}`,
      streamerId,
      options.isMonitored ?? true,
    ]
  );
  return channelId;
}

async function seedFollow(ownerId: string, channelId: string, followedAt: string): Promise<string> {
  const id = `follow-${ownerId}-${channelId}`;
  await pg.exec(
    `INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
     VALUES ($1, $2, 'viewer', $3, $4::timestamp)`,
    [id, ownerId, channelId, followedAt]
  );
  return id;
}

describePg("syncFollowsForOwner 追蹤同步寫入（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
       VALUES ($1, $2, 'FollowSyncPg', CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP),
              ($3, $4, 'FollowSyncOtherPg', CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP)`,
      [OWNER_ID, `twitch-${OWNER_ID}`, OTHER_OWNER_ID, `twitch-${OTHER_OWNER_ID}`]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(`DELETE FROM user_follows`);
    await pg.exec(`DELETE FROM channels`);
    await pg.exec(`DELETE FROM streamers`);
    await pg.exec(`UPDATE viewers SET "isAnonymized" = false`);
    getUsersByIdsMock.mockReset();
    getUsersByIdsMock.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({
        id,
        login: id,
        displayName: `Display ${id}`,
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: `https://example.com/${id}.png`,
        offlineImageUrl: "",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
      }))
    );
  });

  it("新增：新頻道建 streamer+channel+follow，followedAt 與監控狀態正確", async () => {
    const { result, wroteCalls } = await sync([
      follow("bc-new-a", "2026-01-02T03:04:05.000Z"),
      follow("bc-new-b", "2026-02-03T04:05:06.000Z"),
    ]);

    expect(result).toMatchObject({ channelsCreated: 2, followsCreated: 2, followsRemoved: 0 });
    expect(wroteCalls).toBe(1);

    const rows = await followRows();
    expect(rows.map((row) => row.twitchChannelId)).toEqual(["bc-new-a", "bc-new-b"]);
    expect(rows[0]!.followedAt.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(rows[1]!.followedAt.toISOString()).toBe("2026-02-03T04:05:06.000Z");

    const channels = (
      await prisma.channel.findMany({
        select: {
          twitchChannelId: true,
          channelName: true,
          isMonitored: true,
          streamer: { select: { twitchUserId: true } },
        },
      })
    ).sort((a, b) => a.twitchChannelId.localeCompare(b.twitchChannelId));
    expect(channels).toHaveLength(2);
    expect(channels[0]).toMatchObject({ channelName: "login-bc-new-a", isMonitored: true });
    // channel 必須接到自己的 streamer，接錯人也算錯
    expect(channels.map((channel) => channel.streamer?.twitchUserId)).toEqual([
      "bc-new-a",
      "bc-new-b",
    ]);

    const streamers = (
      await prisma.streamer.findMany({
        select: { twitchUserId: true, displayName: true, avatarUrl: true },
      })
    ).sort((a, b) => a.twitchUserId.localeCompare(b.twitchUserId));
    expect(streamers).toEqual([
      {
        twitchUserId: "bc-new-a",
        displayName: "Display bc-new-a",
        avatarUrl: "https://example.com/bc-new-a.png",
      },
      {
        twitchUserId: "bc-new-b",
        displayName: "Display bc-new-b",
        avatarUrl: "https://example.com/bc-new-b.png",
      },
    ]);
  });

  it("不變：同一清單重跑不新增、不刪除、不重複列、不排摘要刷新", async () => {
    const items = [follow("bc-same-a", "2026-01-02T03:04:05.000Z")];
    await sync(items);
    const before = await followRows();

    const { result, wroteCalls } = await sync(items);

    expect(result).toMatchObject({ channelsCreated: 0, followsCreated: 0, followsRemoved: 0 });
    expect(wroteCalls).toBe(0);
    expect(await followRows()).toEqual(before);
    expect(await prisma.channel.count()).toBe(1);
    expect(await prisma.streamer.count()).toBe(1);
  });

  it("移除+更新：退追刪除、followedAt 變更更新、未變列保留原 id、他人追蹤不受影響", async () => {
    const channelKeep = await seedChannel("bc-keep", { withStreamer: true });
    const channelUpdate = await seedChannel("bc-update", { withStreamer: true });
    const channelRemove = await seedChannel("bc-remove", { withStreamer: true });
    const keepFollowId = await seedFollow(OWNER_ID, channelKeep, "2026-01-01 00:00:00");
    await seedFollow(OWNER_ID, channelUpdate, "2026-01-01 00:00:00");
    await seedFollow(OWNER_ID, channelRemove, "2026-01-01 00:00:00");
    // 他人也追蹤同一個被退追的頻道：刪除只能刪 owner 自己的列
    await seedFollow(OTHER_OWNER_ID, channelRemove, "2026-01-01 00:00:00");
    // 他人還追蹤一個本人沒追、清單也沒有的頻道：loadExistingFollowMap
    // 若漏 userId 條件，這列會被當成本人的退追刪掉（不靠列順序僥倖）
    const channelOtherOnly = await seedChannel("bc-other-only", { withStreamer: true });
    await seedFollow(OTHER_OWNER_ID, channelOtherOnly, "2026-01-01 00:00:00");

    const { result } = await sync([
      follow("bc-keep", "2026-01-01T00:00:00.000Z"),
      follow("bc-update", "2026-03-01T00:00:00.000Z"),
      follow("bc-brand-new", "2026-03-02T00:00:00.000Z"),
    ]);

    expect(result).toMatchObject({ followsCreated: 2, followsRemoved: 1 });

    const rows = await followRows();
    expect(rows.map((row) => row.twitchChannelId)).toEqual([
      "bc-brand-new",
      "bc-keep",
      "bc-update",
    ]);
    const keep = rows.find((row) => row.twitchChannelId === "bc-keep");
    expect(keep?.id).toBe(keepFollowId);
    expect(keep?.followedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    const updated = rows.find((row) => row.twitchChannelId === "bc-update");
    expect(updated?.followedAt.toISOString()).toBe("2026-03-01T00:00:00.000Z");

    const otherRows = await followRows(OTHER_OWNER_ID);
    expect(otherRows.map((row) => row.twitchChannelId)).toEqual(["bc-other-only", "bc-remove"]);
  });

  it("清單不完整（error）時不刪除既有追蹤", async () => {
    const channelId = await seedChannel("bc-incomplete", { withStreamer: true });
    await seedFollow(OWNER_ID, channelId, "2026-01-01 00:00:00");

    const { result } = await sync([], "error");

    expect(result).toMatchObject({ followsRemoved: 0, followStatus: "error" });
    expect((await followRows()).map((row) => row.twitchChannelId)).toEqual(["bc-incomplete"]);
  });

  it("仍被追蹤的停用頻道恢復監控並重設直播快取（updateMany 路徑）", async () => {
    const channelId = await seedChannel("bc-reenable", {
      isMonitored: false,
      withStreamer: true,
    });
    await pg.exec(
      `UPDATE channels
          SET "isLive" = true, "currentViewerCount" = 99,
              "currentStreamStartedAt" = '2026-01-01 00:00:00'::timestamp,
              "lastLiveCheckAt" = '2026-01-01 01:00:00'::timestamp
        WHERE id = $1`,
      [channelId]
    );
    await seedFollow(OWNER_ID, channelId, "2026-01-01 00:00:00");

    await sync([follow("bc-reenable", "2026-01-01T00:00:00.000Z")]);

    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: {
        isMonitored: true,
        isLive: true,
        currentViewerCount: true,
        currentStreamStartedAt: true,
        lastLiveCheckAt: true,
      },
    });
    expect(channel).toEqual({
      isMonitored: true,
      isLive: false,
      currentViewerCount: 0,
      currentStreamStartedAt: null,
      lastLiveCheckAt: null,
    });
  });

  it("擁有者已匿名化：整批不寫（不建頻道/streamer/follow）", async () => {
    await pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [OWNER_ID]);

    const { result, wroteCalls } = await sync([follow("bc-anon", "2026-01-02T03:04:05.000Z")]);

    expect(result.ownerIneligible).toBe(true);
    expect(wroteCalls).toBe(0);
    expect(await prisma.channel.count()).toBe(0);
    expect(await prisma.streamer.count()).toBe(0);
    expect(await prisma.userFollow.count()).toBe(0);
  });

  // 衝突分支：getUsersByIds 在查詢之後、寫入交易之前被 await，
  // 在掛勾內插入 streamer+channel，寫入必然走 ON CONFLICT DO UPDATE。
  // 必須斷言 id 等於種子 id：掛勾失敗被吞時全新頻道的預設值剛好
  // 等於「重設後」期望值，不驗 id 會假綠（辯論）。
  async function seedConflictChannel(
    twitchChannelId: string,
    isMonitored: boolean
  ): Promise<{ channelId: string; streamerId: string }> {
    const channelId = `channel-${twitchChannelId}`;
    const streamerId = `streamer-${twitchChannelId}`;
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
       VALUES ($1, $2, 'Seed Old Name', 'https://example.com/old.png', CURRENT_TIMESTAMP)`,
      [streamerId, twitchChannelId]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId",
                             source, "isMonitored", "isLive", "currentViewerCount",
                             "currentStreamStartedAt", "lastLiveCheckAt", "updatedAt")
       VALUES ($1, $2, 'seed-old-name', 'https://www.twitch.tv/seed-old-name', $3,
               'external', $4, true, 99, '2026-01-01 00:00:00'::timestamp,
               '2026-01-01 01:00:00'::timestamp, CURRENT_TIMESTAMP)`,
      [channelId, twitchChannelId, streamerId, isMonitored]
    );
    return { channelId, streamerId };
  }

  it("衝突分支（停用+殭屍直播快取）：DO UPDATE 重設快取、更新名稱、保留原 id", async () => {
    let seeded: { channelId: string; streamerId: string } | undefined;
    getUsersByIdsMock.mockImplementationOnce(async (ids: string[]) => {
      seeded = await seedConflictChannel("bc-conflict-off", false);
      return ids.map((id) => ({
        id,
        login: id,
        displayName: `Display ${id}`,
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: `https://example.com/${id}.png`,
        offlineImageUrl: "",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
      }));
    });

    await sync([follow("bc-conflict-off", "2026-01-02T03:04:05.000Z")]);

    const channel = await prisma.channel.findUnique({
      where: { twitchChannelId: "bc-conflict-off" },
      select: {
        id: true,
        channelName: true,
        isMonitored: true,
        isLive: true,
        currentViewerCount: true,
        currentStreamStartedAt: true,
        lastLiveCheckAt: true,
        streamerId: true,
      },
    });
    expect(channel).toEqual({
      id: seeded?.channelId,
      channelName: "login-bc-conflict-off",
      isMonitored: true,
      isLive: false,
      currentViewerCount: 0,
      currentStreamStartedAt: null,
      lastLiveCheckAt: null,
      streamerId: seeded?.streamerId,
    });
    const streamer = await prisma.streamer.findUnique({
      where: { twitchUserId: "bc-conflict-off" },
      select: { id: true, displayName: true, avatarUrl: true },
    });
    expect(streamer).toEqual({
      id: seeded?.streamerId,
      displayName: "Display bc-conflict-off",
      avatarUrl: "https://example.com/bc-conflict-off.png",
    });
    expect((await followRows()).map((row) => row.twitchChannelId)).toEqual(["bc-conflict-off"]);
  });

  it("衝突分支（監控中+正在直播）：DO UPDATE 保留直播快取、保留原 id", async () => {
    let seeded: { channelId: string; streamerId: string } | undefined;
    getUsersByIdsMock.mockImplementationOnce(async (ids: string[]) => {
      seeded = await seedConflictChannel("bc-conflict-on", true);
      return ids.map((id) => ({
        id,
        login: id,
        displayName: `Display ${id}`,
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: `https://example.com/${id}.png`,
        offlineImageUrl: "",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
      }));
    });

    await sync([follow("bc-conflict-on", "2026-01-02T03:04:05.000Z")]);

    const channel = await prisma.channel.findUnique({
      where: { twitchChannelId: "bc-conflict-on" },
      select: {
        id: true,
        isMonitored: true,
        isLive: true,
        currentViewerCount: true,
        currentStreamStartedAt: true,
        lastLiveCheckAt: true,
      },
    });
    expect(channel?.id).toBe(seeded?.channelId);
    expect(channel).toMatchObject({ isMonitored: true, isLive: true, currentViewerCount: 99 });
    expect(channel?.currentStreamStartedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(channel?.lastLiveCheckAt?.toISOString()).toBe("2026-01-01T01:00:00.000Z");
  });

  it("updateMany 守衛：規劃後被別的路徑啟用並開台的頻道，快取不被重設", async () => {
    const channelId = await seedChannel("bc-guard", { isMonitored: false, withStreamer: true });
    await seedFollow(OWNER_ID, channelId, "2026-01-01 00:00:00");
    // 清單含全新頻道讓 hydrate 掛勾觸發；掛勾內把停用頻道改成監控中+直播
    getUsersByIdsMock.mockImplementationOnce(async (ids: string[]) => {
      await pg.exec(
        `UPDATE channels
            SET "isMonitored" = true, "isLive" = true, "currentViewerCount" = 42,
                "currentStreamStartedAt" = '2026-01-01 00:00:00'::timestamp,
                "lastLiveCheckAt" = '2026-01-01 01:00:00'::timestamp
          WHERE id = $1`,
        [channelId]
      );
      return ids.map((id) => ({
        id,
        login: id,
        displayName: `Display ${id}`,
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: `https://example.com/${id}.png`,
        offlineImageUrl: "",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
      }));
    });

    await sync([
      follow("bc-guard", "2026-01-01T00:00:00.000Z"),
      follow("bc-guard-new", "2026-01-02T00:00:00.000Z"),
    ]);

    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { isMonitored: true, isLive: true, currentViewerCount: true, lastLiveCheckAt: true },
    });
    expect(channel).toMatchObject({ isMonitored: true, isLive: true, currentViewerCount: 42 });
    expect(channel?.lastLiveCheckAt?.toISOString()).toBe("2026-01-01T01:00:00.000Z");
  });

  it("抓清單期間新寫入的追蹤：同日期不重複 upsert（IS DISTINCT）、不在清單內不被刪（OJ）", async () => {
    const channelSame = await seedChannel("bc-race-same", { withStreamer: true });
    const channelNotListed = await seedChannel("bc-race-unlisted", { withStreamer: true });
    let raceFollowId = "";
    const { result } = await sync(
      [follow("bc-race-same", "2026-01-01T00:00:00.000Z")],
      "complete",
      OWNER_ID,
      {
        onFetch: async () => {
          // loadExistingFollowMap 已讀完之後才寫入：規劃看不到這兩列
          raceFollowId = await seedFollow(OWNER_ID, channelSame, "2026-01-01 00:00:00");
          await seedFollow(OWNER_ID, channelNotListed, "2026-01-01 00:00:00");
        },
      }
    );

    // 同日期衝突被 IS DISTINCT 擋下：0 筆寫入、原列不動；
    // 不在清單內的並行新追蹤不在 existing 快照裡，不可被差異刪除
    expect(result).toMatchObject({ followsCreated: 0, followsRemoved: 0 });
    const rows = await followRows();
    expect(rows.map((row) => row.twitchChannelId)).toEqual(["bc-race-same", "bc-race-unlisted"]);
    expect(rows.find((row) => row.twitchChannelId === "bc-race-same")?.id).toBe(raceFollowId);
  });

  it("匿名化+既有監控中頻道：follow upsert 閘門擋下，followedAt 不更新", async () => {
    const channelId = await seedChannel("bc-anon-existing", { withStreamer: true });
    await seedFollow(OWNER_ID, channelId, "2026-01-01 00:00:00");
    await pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [OWNER_ID]);

    const { result } = await sync([follow("bc-anon-existing", "2026-03-01T00:00:00.000Z")]);

    expect(result.ownerIneligible).toBe(true);
    const rows = await followRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.followedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("匿名化+既有追蹤+空清單：刪除前複查擋下，不刪追蹤", async () => {
    const channelId = await seedChannel("bc-anon-delete", { withStreamer: true });
    await seedFollow(OWNER_ID, channelId, "2026-01-01 00:00:00");
    await pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [OWNER_ID]);

    const { result } = await sync([]);

    expect(result).toMatchObject({ ownerIneligible: true, followsRemoved: 0 });
    expect((await followRows()).map((row) => row.twitchChannelId)).toEqual(["bc-anon-delete"]);
  });

  it("streamer 型別擁有者資格：正常可同步、匿名化前綴擋下、底線跳脫不誤擋", async () => {
    // twitchUserId 含底線但非匿名化前綴：NOT LIKE 的 \_ 跳脫若失效，
    // 'DELETED_USER_%' 的底線當萬用字元會誤擋這個合法 streamer
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
       VALUES ('streamer-owner-ok', 'DELETEDXUSER_1', 'OwnerOk', 'https://example.com/o.png',
               CURRENT_TIMESTAMP),
              ('streamer-owner-anon', 'DELETED_USER_999', 'OwnerAnon',
               'https://example.com/o.png', CURRENT_TIMESTAMP)`
    );

    const ok = await sync(
      [follow("bc-streamer-owner", "2026-01-02T00:00:00.000Z")],
      "complete",
      "streamer-owner-ok",
      { ownerType: AccountType.STREAMER }
    );
    expect(ok.result).toMatchObject({ ownerIneligible: false, followsCreated: 1 });

    const anon = await sync(
      [follow("bc-streamer-anon", "2026-01-02T00:00:00.000Z")],
      "complete",
      "streamer-owner-anon",
      { ownerType: AccountType.STREAMER }
    );
    expect(anon.result.ownerIneligible).toBe(true);
    expect(await prisma.channel.count({ where: { twitchChannelId: "bc-streamer-anon" } })).toBe(0);
  });
});
