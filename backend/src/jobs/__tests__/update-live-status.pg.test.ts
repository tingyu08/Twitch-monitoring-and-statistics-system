/**
 * 直播狀態批次 UPDATE 的真 PostgreSQL 整合測試（第 6 輪審查 ADO，rescore-2 #39）。
 *
 * buildChangedChannelUpdateQuery 的 raw SQL 含三道守衛：isMonitored
 * （停用頻道不可寫回）、SY（已下播且 isLiveValue 為 NULL 時不寫回舊
 * 觀眾數）、IS DISTINCT（無變化不更新、連 lastLiveCheckAt 都不動）。
 * 單元測試只驗 SQL 字串（isMonitored 有字串斷言，SY/IS DISTINCT 語意
 * 驗不到）。這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，values 列照正式呼叫端
 * （update-live-status.job.ts 批次寫入）的形狀組。
 */

jest.mock("../../db/prisma", () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require("../../../test-helpers/pg-test-db").mockPrismaModule("live_status_pg"),
  isConnectionReady: () => true,
  warmupConnection: async () => undefined,
}));

jest.mock("../../services/websocket.gateway", () => ({
  webSocketGateway: { broadcastStreamStatus: jest.fn() },
}));

import { Prisma } from "@prisma/client";

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { buildChangedChannelUpdateQuery } from "../update-live-status.job";

const pg = createPgTestDb("live_status_pg");

const CHECKED_AT = new Date("2026-09-30T12:00:00.000Z");
const OLD_CHECKED_AT = "2026-09-30 11:00:00";

interface ChannelSeed {
  twitchChannelId: string;
  isMonitored?: boolean;
  isLive?: boolean;
  currentViewerCount?: number;
  currentTitle?: string | null;
  currentGameName?: string | null;
  currentStreamStartedAt?: string | null;
}

async function seedChannel(seed: ChannelSeed): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "isLive",
                           "currentViewerCount", "currentTitle", "currentGameName",
                           "currentStreamStartedAt", "lastLiveCheckAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamp, $10::timestamp, CURRENT_TIMESTAMP)`,
    [
      `channel-${seed.twitchChannelId}`,
      seed.twitchChannelId,
      `login-${seed.twitchChannelId}`,
      seed.isMonitored ?? true,
      seed.isLive ?? false,
      seed.currentViewerCount ?? 0,
      seed.currentTitle ?? null,
      seed.currentGameName ?? null,
      seed.currentStreamStartedAt ?? null,
      OLD_CHECKED_AT,
    ]
  );
}

interface LiveUpdate {
  twitchId: string;
  isLive: boolean | null;
  viewerCount: number;
  title: string | null;
  gameName: string | null;
  startedAt: Date | null;
}

/** 照正式呼叫端的 values 列形狀執行批次 UPDATE，回傳受影響列數 */
async function applyUpdates(updates: LiveUpdate[]): Promise<number> {
  const values = updates.map(
    (update) =>
      Prisma.sql`(
        ${update.twitchId}::text,
        ${update.isLive}::boolean,
        ${update.viewerCount}::integer,
        ${update.title}::text,
        ${update.gameName}::text,
        ${update.startedAt}::timestamptz,
        ${CHECKED_AT}::timestamptz
      )`
  );
  return prisma.$executeRaw(buildChangedChannelUpdateQuery(values));
}

async function channelState(twitchChannelId: string) {
  return prisma.channel.findUnique({
    where: { twitchChannelId },
    select: {
      isLive: true,
      currentViewerCount: true,
      currentTitle: true,
      currentGameName: true,
      currentStreamStartedAt: true,
      lastLiveCheckAt: true,
    },
  });
}

describePg("buildChangedChannelUpdateQuery 直播狀態批次更新（PostgreSQL）", () => {
  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));
  beforeEach(async () => {
    await pg.exec(`DELETE FROM channels`);
  });

  it("監控中頻道開台：isLive/觀眾數/標題/遊戲/開始時間/檢查時間全寫入", async () => {
    await seedChannel({ twitchChannelId: "live-go", isLive: false });

    const affected = await applyUpdates([
      {
        twitchId: "live-go",
        isLive: true,
        viewerCount: 123,
        title: "開台標題",
        gameName: "遊戲名",
        startedAt: new Date("2026-09-30T11:30:00.000Z"),
      },
    ]);

    expect(affected).toBe(1);
    const state = await channelState("live-go");
    expect(state).toMatchObject({
      isLive: true,
      currentViewerCount: 123,
      currentTitle: "開台標題",
      currentGameName: "遊戲名",
    });
    expect(state?.currentStreamStartedAt?.toISOString()).toBe("2026-09-30T11:30:00.000Z");
    expect(state?.lastLiveCheckAt?.toISOString()).toBe(CHECKED_AT.toISOString());
  });

  it("停用頻道不寫回（isMonitored 守衛）：同批監控中頻道照常更新", async () => {
    await seedChannel({ twitchChannelId: "live-off", isMonitored: false, isLive: false });
    await seedChannel({ twitchChannelId: "live-on", isMonitored: true, isLive: false });

    const affected = await applyUpdates([
      {
        twitchId: "live-off",
        isLive: true,
        viewerCount: 999,
        title: "殭屍標題",
        gameName: null,
        startedAt: new Date("2026-09-30T11:30:00.000Z"),
      },
      {
        twitchId: "live-on",
        isLive: true,
        viewerCount: 10,
        title: "正常標題",
        gameName: null,
        startedAt: new Date("2026-09-30T11:30:00.000Z"),
      },
    ]);

    expect(affected).toBe(1);
    const off = await channelState("live-off");
    expect(off).toMatchObject({ isLive: false, currentViewerCount: 0, currentTitle: null });
    expect(off?.lastLiveCheckAt?.toISOString()).toBe("2026-09-30T11:00:00.000Z");
    expect((await channelState("live-on"))?.isLive).toBe(true);
  });

  it("下播：isLive 轉 false、觀眾數歸零、開始時間清空、標題保留舊值", async () => {
    await seedChannel({
      twitchChannelId: "live-end",
      isLive: true,
      currentViewerCount: 456,
      currentTitle: "下播前標題",
      currentGameName: "下播前遊戲",
      currentStreamStartedAt: "2026-09-30 10:00:00",
    });

    const affected = await applyUpdates([
      {
        twitchId: "live-end",
        isLive: false,
        viewerCount: 0,
        title: null,
        gameName: null,
        startedAt: null,
      },
    ]);

    expect(affected).toBe(1);
    const state = await channelState("live-end");
    expect(state).toMatchObject({
      isLive: false,
      currentViewerCount: 0,
      currentTitle: "下播前標題",
      currentGameName: "下播前遊戲",
      currentStreamStartedAt: null,
    });
    expect(state?.lastLiveCheckAt?.toISOString()).toBe(CHECKED_AT.toISOString());
  });

  it("已下播且 isLiveValue 為 NULL：不寫回舊觀眾數（SY 守衛）", async () => {
    await seedChannel({
      twitchChannelId: "live-stale",
      isLive: false,
      currentViewerCount: 50,
      currentTitle: "舊標題",
    });

    const affected = await applyUpdates([
      {
        twitchId: "live-stale",
        isLive: null,
        viewerCount: 0,
        title: null,
        gameName: null,
        startedAt: null,
      },
    ]);

    expect(affected).toBe(0);
    const state = await channelState("live-stale");
    expect(state).toMatchObject({ isLive: false, currentViewerCount: 50, currentTitle: "舊標題" });
    expect(state?.lastLiveCheckAt?.toISOString()).toBe("2026-09-30T11:00:00.000Z");
  });

  it("無變化更新不寫入：同批有變化頻道照常更新、無變化者 lastLiveCheckAt 維持舊值", async () => {
    await seedChannel({
      twitchChannelId: "live-same",
      isLive: true,
      currentViewerCount: 77,
      currentTitle: "同標題",
      currentGameName: "同遊戲",
      currentStreamStartedAt: "2026-09-30 10:00:00",
    });
    await seedChannel({ twitchChannelId: "live-changed", isLive: false });

    // 同批放有變化頻道：EXISTS 關聯條件若被拿掉，無變化頻道也會被
    // 別人的變化觸發更新（lastLiveCheckAt 被寫新值）
    const affected = await applyUpdates([
      {
        twitchId: "live-same",
        isLive: true,
        viewerCount: 77,
        title: "同標題",
        gameName: "同遊戲",
        startedAt: new Date("2026-09-30T10:00:00.000Z"),
      },
      {
        twitchId: "live-changed",
        isLive: true,
        viewerCount: 5,
        title: "新標題",
        gameName: null,
        startedAt: new Date("2026-09-30T11:30:00.000Z"),
      },
    ]);

    expect(affected).toBe(1);
    expect((await channelState("live-same"))?.lastLiveCheckAt?.toISOString()).toBe(
      "2026-09-30T11:00:00.000Z"
    );
    expect((await channelState("live-changed"))?.isLive).toBe(true);
  });

  // 直播中純 metadata 更新（isLiveValue NULL）：最常走的路徑。
  // 每列只變一欄，逐條驗四條 IS DISTINCT 與 SY 守衛的 OR 半邊
  // （刪掉 OR channels.isLive=true 時這四列全停擺）；標題/遊戲/
  // 開始時間從 NULL 起，順便抓 IS DISTINCT 被改成 <>（NULL 比較
  // 永遠不成立、更新會被擋）。
  it.each([
    {
      name: "只變觀眾數",
      seed: { currentViewerCount: 10, currentTitle: "標題", currentGameName: "遊戲" },
      update: { viewerCount: 20, title: "標題", gameName: "遊戲", startedAt: null },
      expected: { currentViewerCount: 20 },
    },
    {
      name: "只變標題（NULL→值）",
      seed: { currentViewerCount: 10, currentTitle: null, currentGameName: "遊戲" },
      update: { viewerCount: 10, title: "新標題", gameName: "遊戲", startedAt: null },
      expected: { currentTitle: "新標題" },
    },
    {
      name: "只變遊戲（NULL→值）",
      seed: { currentViewerCount: 10, currentTitle: "標題", currentGameName: null },
      update: { viewerCount: 10, title: "標題", gameName: "新遊戲", startedAt: null },
      expected: { currentGameName: "新遊戲" },
    },
    {
      name: "只變開始時間（NULL→值）",
      seed: { currentViewerCount: 10, currentTitle: "標題", currentGameName: "遊戲" },
      update: {
        viewerCount: 10,
        title: "標題",
        gameName: "遊戲",
        startedAt: new Date("2026-09-30T10:30:00.000Z"),
      },
      expected: {},
    },
  ])("直播中純 metadata 更新：$name", async ({ seed, update, expected }) => {
    await seedChannel({ twitchChannelId: "live-meta", isLive: true, ...seed });

    const affected = await applyUpdates([{ twitchId: "live-meta", isLive: null, ...update }]);

    expect(affected).toBe(1);
    const state = await channelState("live-meta");
    expect(state?.isLive).toBe(true);
    expect(state).toMatchObject(expected);
    if (update.startedAt) {
      expect(state?.currentStreamStartedAt?.toISOString()).toBe(update.startedAt.toISOString());
    }
    expect(state?.lastLiveCheckAt?.toISOString()).toBe(CHECKED_AT.toISOString());
  });
});
