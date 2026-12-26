/**
 * subscription-sync 訂閱趨勢的真 PostgreSQL 整合測試。
 *
 * 趨勢只讀 subscription_snapshots；channel_daily_stats 舊訂閱列
 * 已停寫、不再 fallback（歷史列處置待盤點決定，見
 * prisma/migrations/README.md）。本檔鎖定：只有舊表列時回空且
 * 不用舊表補缺日（附正向對照證明查詢真的有跑）、snapshot 的
 * LAG delta 與 lagStart 邊界、無 channel 回空、未知 range 退回
 * 30 天窗。TEST_POSTGRES_URL 未設時整檔 skip（CI 已設
 * postgres:17）；本機 PGlite 須 --runInBand，CI 為準。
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

describePg("subscription-sync 訂閱趨勢（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("只有舊表列：回空不 fallback，正向對照證明查詢有跑", async () => {
    const streamerId = "streamer-subsync-legacy";
    const channelId = "channel-subsync-legacy";
    await seedStreamerChannel(streamerId, channelId);
    // snapshot 恰在 lagStart（7 天前）只進內層 LAG、外層窗外；
    // 舊表列在視窗內也不取（fallback 已移除）
    await seedSnapshot(streamerId, 7, 999);
    await seedDailySubs(channelId, 6, 100, 10);
    await seedDailySubs(channelId, 3, 120, null);
    await seedDailySubs(channelId, 0, 130, 10);

    const trend = await getSubscriptionTrend(streamerId, "7d");
    expect(trend.data).toEqual([]);
    expect(trend).toMatchObject({ range: "7d", currentDataDays: 0, availableDays: 0 });

    // 正向對照：補一筆視窗內 snapshot 就查得到（delta 對 lagStart
    // 那筆算），證明上面的空不是 seed 失效或查詢沒跑
    await seedSnapshot(streamerId, 6, 1000);
    const withSnapshot = await getSubscriptionTrend(streamerId, "7d");
    expect(withSnapshot.data).toEqual([{ date: dayKey(6), subsTotal: 1000, subsDelta: 1 }]);
  });

  it("視窗內有 snapshot：只讀 snapshot，不混舊表", async () => {
    const streamerId = "streamer-subsync-snap";
    const channelId = "channel-subsync-snap";
    await seedStreamerChannel(streamerId, channelId);
    await seedSnapshot(streamerId, 2, 200);
    await seedSnapshot(streamerId, 1, 210);
    // 同日舊列不混入；無 snapshot 的日子也不用舊表補
    await seedDailySubs(channelId, 1, 555, 55);
    await seedDailySubs(channelId, 4, 444, 44);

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
    // 30 天窗 cutoff = 29 天前：29 天前含、30 天前只進 LAG 不進
    // 外層（delta 15 證明 30 天前那列存在、只是被外層排除）；
    // 舊表列不取。bogus 被當 7d 會少一列、當 90d 會多一列
    await seedSnapshot(streamerId, 30, 10);
    await seedSnapshot(streamerId, 29, 25);
    await seedDailySubs(channelId, 29, 20, 2);
    const trend = await getSubscriptionTrend(streamerId, "bogus");
    expect(trend.range).toBe("bogus");
    expect(trend.data).toEqual([{ date: dayKey(29), subsTotal: 25, subsDelta: 15 }]);
  });
});
