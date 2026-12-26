/**
 * subscription-sync 訂閱趨勢舊表 fallback 的真 PostgreSQL 整合測試
 * （第 6 輪審查 AEA，rescore-2 #39）。
 *
 * revenue-stats.pg.test.ts 已覆蓋 subscription_snapshots 的 LAG delta；
 * 本檔補：視窗內無 snapshot 時退回 channel_daily_stats（subsTotal 非
 * null 才取、cutoff 邊界含當天、排序）、snapshot 在 lagStart 之前不
 * 擋 fallback、snapshot 存在時不讀舊表、無 channel 回空、未知 range
 * 退回 30 天。TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；
 * 本機 PGlite 須 --runInBand，CI 為準。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("subs_sync_pg")
);

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { getSubscriptionTrend } from "../subscription-sync.service";

const pg = createPgTestDb("subs_sync_pg");

function dayKey(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function seedStreamerChannel(streamerId: string, channelId: string): Promise<void> {
  await pg.exec(
    `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
    [streamerId, `twitch-${streamerId}`, streamerId]
  );
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [channelId, `twitch-${channelId}`, `login-${channelId}`, streamerId]
  );
}

async function seedDailySubs(
  channelId: string,
  daysAgo: number,
  subsTotal: number | null,
  subsDelta: number | null
): Promise<void> {
  await pg.exec(
    `INSERT INTO channel_daily_stats
       (id, "channelId", date, "subsTotal", "subsDelta", "updatedAt")
     VALUES ($1, $2, $3::timestamp, $4, $5, CURRENT_TIMESTAMP)`,
    [`cds-${channelId}-${daysAgo}`, channelId, `${dayKey(daysAgo)} 00:00:00`, subsTotal, subsDelta]
  );
}

async function seedSnapshot(streamerId: string, daysAgo: number, total: number): Promise<void> {
  await pg.exec(
    `INSERT INTO subscription_snapshots (id, "streamerId", "snapshotDate", "totalSubscribers")
     VALUES ($1, $2, $3::timestamp, $4)`,
    [`snap-${streamerId}-${daysAgo}`, streamerId, `${dayKey(daysAgo)} 00:00:00`, total]
  );
}

describePg("subscription-sync 趨勢 fallback（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("無 snapshot：退回舊表，cutoff 邊界含、subsTotal null 列排除、窗外不取", async () => {
    const streamerId = "streamer-subsync-legacy";
    const channelId = "channel-subsync-legacy";
    await seedStreamerChannel(streamerId, channelId);
    // 7d cutoff = 6 天前；snapshot 恰在 lagStart（7 天前）只進內層查詢、
    // 外層窗外，不擋 fallback（外層條件寫反會讓它擋住或混入）
    await seedSnapshot(streamerId, 7, 999);
    await seedDailySubs(channelId, 7, 90, 1);
    await seedDailySubs(channelId, 6, 100, 10);
    await seedDailySubs(channelId, 5, null, null);
    await seedDailySubs(channelId, 3, 120, null);
    await seedDailySubs(channelId, 0, 130, 10);

    const trend = await getSubscriptionTrend(streamerId, "7d");
    expect(trend.data).toEqual([
      { date: dayKey(6), subsTotal: 100, subsDelta: 10 },
      { date: dayKey(3), subsTotal: 120, subsDelta: null },
      { date: dayKey(0), subsTotal: 130, subsDelta: 10 },
    ]);
    expect(trend).toMatchObject({ range: "7d", currentDataDays: 3, availableDays: 3 });
  });

  it("視窗內有 snapshot：只讀 snapshot，不混舊表", async () => {
    const streamerId = "streamer-subsync-snap";
    const channelId = "channel-subsync-snap";
    await seedStreamerChannel(streamerId, channelId);
    await seedSnapshot(streamerId, 2, 200);
    await seedSnapshot(streamerId, 1, 210);
    await seedDailySubs(channelId, 1, 555, 55);

    const trend = await getSubscriptionTrend(streamerId, "7d");
    expect(trend.data).toEqual([
      { date: dayKey(2), subsTotal: 200, subsDelta: null },
      { date: dayKey(1), subsTotal: 210, subsDelta: 10 },
    ]);
  });

  it("無 channel 回空；未知 range 退回 30 天窗", async () => {
    const orphan = await getSubscriptionTrend("streamer-subsync-missing", "7d");
    expect(orphan).toMatchObject({ data: [], currentDataDays: 0, availableDays: 0 });

    const streamerId = "streamer-subsync-range";
    const channelId = "channel-subsync-range";
    await seedStreamerChannel(streamerId, channelId);
    // 30 天窗 cutoff = 29 天前：29 天前含、30 天前不含
    await seedDailySubs(channelId, 30, 10, 1);
    await seedDailySubs(channelId, 29, 20, 2);
    const trend = await getSubscriptionTrend(streamerId, "bogus");
    expect(trend.range).toBe("bogus");
    expect(trend.data).toEqual([{ date: dayKey(29), subsTotal: 20, subsDelta: 2 }]);
  });
});
