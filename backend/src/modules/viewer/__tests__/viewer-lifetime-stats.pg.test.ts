/**
 * 足跡頁統計的真 PostgreSQL 整合測試。
 *
 * 單元測試把彙總 mock 掉，驗不到「心跳只累加總量之後再讀，平均與
 * 天數真的跟上」這條完整路徑。這支種下心跳寫入後的資料列形狀
 * （總時數是現值、其餘停在上次彙總），走 getStats 真碼讀取。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）。
 */

jest.mock("../../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../../test-helpers/pg-test-db") as typeof import("../../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("footprint_pg");
});

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { viewerLifetimeStatsService } from "../viewer-lifetime-stats.service";

const pg = createPgTestDb("footprint_pg");

const VIEWER_ID = "viewer-footprint-pg";
const CHANNEL_ID = "channel-footprint-pg";

// 日期都由同一時刻推算，種子跨 UTC 午夜也仍是連續兩天
const startedAt = new Date();

function dayKey(daysAgo: number): string {
  const d = new Date(startedAt);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function insertDaily(daysAgo: number, watchSeconds: number): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
     VALUES ($1, $2, $3, $4::date, $5, 'extension', now())`,
    [`daily-footprint-${daysAgo}`, VIEWER_ID, CHANNEL_ID, dayKey(daysAgo), watchSeconds]
  );
}

describePg("足跡頁統計（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt") VALUES ($1, 'tw-viewer', now())`,
      [VIEWER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'tw-channel', 'footprint_channel', now())`,
      [CHANNEL_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  it("彙總過之後再觀看：日平均、活躍與連續天數都跟著總時數更新", async () => {
    // 首日 5 分鐘時彙總過，當天後來看到 180 分鐘
    await insertDaily(1, 180 * 60);
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalSessions",
          "avgSessionMinutes", "trackingDays", "longestStreakDays", "currentStreakDays",
          "activeDaysLast30", "activeDaysLast90", "mostActiveMonth", "mostActiveMonthCount",
          "updatedAt")
       VALUES ('lifetime-footprint', $1, $2, 180, 1, 5, 1, 1, 1, 1, 1, $3, 1, now())`,
      [VIEWER_ID, CHANNEL_ID, dayKey(1).slice(0, 7)]
    );

    const firstDay = await viewerLifetimeStatsService.getStats(VIEWER_ID, CHANNEL_ID);

    expect(firstDay.lifetimeStats?.watchTime).toMatchObject({
      totalMinutes: 180,
      avgSessionMinutes: 180,
    });

    // 隔天再看 60 分鐘，心跳只累加總時數
    await insertDaily(0, 60 * 60);
    await pg.exec(
      `UPDATE viewer_channel_lifetime_stats SET "totalWatchTimeMinutes" = 240
        WHERE id = 'lifetime-footprint'`
    );

    const secondDay = await viewerLifetimeStatsService.getStats(VIEWER_ID, CHANNEL_ID);

    expect(secondDay.lifetimeStats).toMatchObject({
      watchTime: { totalMinutes: 240, avgSessionMinutes: 120 },
      loyalty: { trackingDays: 2, longestStreakDays: 2, currentStreakDays: 2 },
      activity: { activeDaysLast30: 2, activeDaysLast90: 2 },
    });
  });
});
