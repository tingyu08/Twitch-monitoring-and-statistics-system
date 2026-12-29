/**
 * 收益/統計 raw SQL 的真 PostgreSQL 整合測試。
 *
 * 涵蓋 Bits 每日重算（覆寫冪等、範圍外不動）、訂閱趨勢 LAG（缺日 delta
 * 為 null、視窗首日靠 cutoff 前一天的快照算得出 delta）、遊戲統計
 * SUM(bigint) 經 Prisma 回 Decimal 時加權平均觀眾不被當 0。
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設），在獨立 schema 重放
 * migrations 建表，走公開入口 getBitsStats / getSubscriptionTrend /
 * getChannelGameStats。日期一律 UTC（jest 以 TZ=UTC 執行）。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("revenue_pg")
);

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { RevenueService } from "../revenue.service";
import { getRevenueCsvExportData } from "../revenue-export.service";
import { getChannelGameStats } from "../streamer.service";
import { getSubscriptionTrend } from "../subscription-sync.service";

const pg = createPgTestDb("revenue_pg");

const DAY_MS = 24 * 60 * 60 * 1000;
const todayStart = new Date();
todayStart.setUTCHours(0, 0, 0, 0);

function dayKey(offsetDays: number): string {
  return new Date(todayStart.getTime() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

async function seedStreamer(streamerId: string): Promise<void> {
  await pg.exec(
    `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
     VALUES ($1, $2, $1, CURRENT_TIMESTAMP)`,
    [streamerId, `twitch-${streamerId}`]
  );
}

async function seedChannel(channelId: string, streamerId: string | null): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "streamerId", "twitchChannelId", "channelName", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [channelId, streamerId, `twitch-${channelId}`, `rev-${channelId}`]
  );
}

describePg("收益/統計 raw SQL（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("Bits 重算覆寫冪等，範圍外的舊聚合列不動", async () => {
    const streamerId = "streamer-bits-pg";
    await seedStreamer(streamerId);
    const cheer = async (id: string, offsetDays: number, bits: number): Promise<void> => {
      await pg.exec(
        `INSERT INTO cheer_events (id, "streamerId", bits, "cheeredAt", "cheeredDate")
         VALUES ($1, $2, $3, $4::timestamp, $5::timestamp)`,
        [id, streamerId, bits, `${dayKey(offsetDays)} 12:00:00`, `${dayKey(offsetDays)} 00:00:00`]
      );
    };
    await cheer("cheer-today-1", 0, 100);
    await cheer("cheer-today-2", 0, 50);
    await cheer("cheer-yesterday", -1, 200);
    await cheer("cheer-old", -20, 5);
    // 既有聚合列先寫錯值：範圍內應被重算覆寫，範圍外（20 天前）不該被動到
    for (const offset of [0, -20]) {
      await pg.exec(
        `INSERT INTO cheer_daily_agg ("streamerId", date, "totalBits", "eventCount", "updatedAt")
         VALUES ($1, $2, 999, 9, CURRENT_TIMESTAMP)`,
        [streamerId, dayKey(offset)]
      );
    }

    const service = new RevenueService();
    const week = await service.getBitsStats(streamerId, 7);
    expect(week).toEqual([
      expect.objectContaining({ date: dayKey(-1), totalBits: 200, eventCount: 1 }),
      expect.objectContaining({ date: dayKey(0), totalBits: 150, eventCount: 2 }),
    ]);
    const oldAgg = await pg.query<{ totalBits: number; eventCount: number }>(
      `SELECT "totalBits", "eventCount" FROM cheer_daily_agg
        WHERE "streamerId" = $1 AND date = $2`,
      [streamerId, dayKey(-20)]
    );
    expect(oldAgg).toEqual([{ totalBits: 999, eventCount: 9 }]);

    // 新增一筆後換視窗再重算：覆寫成新總和，不是累加成 330
    await cheer("cheer-today-3", 0, 30);
    const eightDays = await service.getBitsStats(streamerId, 8);
    expect(eightDays).toContainEqual(
      expect.objectContaining({ date: dayKey(0), totalBits: 180, eventCount: 3 })
    );

    // 視窗拉到 30 天涵蓋舊資料後，舊列也被重算修正
    const month = await service.getBitsStats(streamerId, 30);
    expect(month).toContainEqual(
      expect.objectContaining({ date: dayKey(-20), totalBits: 5, eventCount: 1 })
    );
  });

  it("訂閱趨勢 LAG：視窗首日有 delta、缺日後 delta 為 null", async () => {
    const streamerId = "streamer-subs-pg";
    await seedStreamer(streamerId);
    await seedChannel("channel-subs-pg", streamerId);
    // 7d 視窗 cutoff = 今天往回 6 天；cutoff 前一天的快照讓首日算得出 delta
    const snapshots: Array<[number, number]> = [
      [-7, 100],
      [-6, 110],
      [-5, 105],
      [-3, 120], // 缺 -4
      [-2, 120],
    ];
    for (const [offset, total] of snapshots) {
      await pg.exec(
        `INSERT INTO subscription_snapshots
           (id, "streamerId", "snapshotDate", "totalSubscribers")
         VALUES ($1, $2, $3::timestamp, $4)`,
        [`snap-${offset}`, streamerId, `${dayKey(offset)} 00:00:00`, total]
      );
    }

    const trend = await getSubscriptionTrend(streamerId, "7d");
    expect(trend.data).toEqual([
      { date: dayKey(-6), subsTotal: 110, subsDelta: 10 },
      { date: dayKey(-5), subsTotal: 105, subsDelta: -5 },
      { date: dayKey(-3), subsTotal: 120, subsDelta: null },
      { date: dayKey(-2), subsTotal: 120, subsDelta: 0 },
    ]);
  });

  it("遊戲統計加權平均觀眾正確（SUM bigint/Decimal 不被當 0）", async () => {
    const channelId = "channel-game-pg";
    await seedChannel(channelId, null);
    const session = async (
      id: string,
      category: string,
      startedOffsetDays: number,
      durationSeconds: number,
      avgViewers: number,
      peakViewers: number,
      ended: boolean
    ): Promise<void> => {
      const started = new Date(todayStart.getTime() + startedOffsetDays * DAY_MS + 3600_000);
      const endedAt = ended ? new Date(started.getTime() + durationSeconds * 1000) : null;
      await pg.exec(
        `INSERT INTO stream_sessions
           (id, "channelId", "startedAt", "endedAt", "durationSeconds",
            category, "avgViewers", "peakViewers", "updatedAt")
         VALUES ($1, $2, $3::timestamp, $4::timestamp, $5, $6, $7, $8, CURRENT_TIMESTAMP)`,
        [
          id,
          channelId,
          started.toISOString().slice(0, 19).replace("T", " "),
          endedAt ? endedAt.toISOString().slice(0, 19).replace("T", " ") : null,
          durationSeconds,
          category,
          avgViewers,
          peakViewers,
        ]
      );
    };
    await session("session-a1", "GameA", -2, 3600, 100, 150, true);
    await session("session-a2", "GameA", -1, 1800, 300, 400, true);
    await session("session-b1", "GameB", -1, 5400, 50, 80, true);
    // 直播中（endedAt null）與視窗外場次不計入
    await session("session-live", "GameA", 0, 0, 9999, 9999, false);
    await session("session-old", "GameB", -40, 7200, 9999, 9999, true);

    const stats = await getChannelGameStats(channelId, "30d");
    const gameA = stats.find((row) => row.gameName === "GameA");
    const gameB = stats.find((row) => row.gameName === "GameB");
    // (100*3600 + 300*1800) / 5400 = 166.67 → 167
    expect(gameA).toMatchObject({
      totalHours: 1.5,
      avgViewers: 167,
      peakViewers: 400,
      streamCount: 2,
      percentage: 50,
    });
    expect(gameB).toMatchObject({
      totalHours: 1.5,
      avgViewers: 50,
      peakViewers: 80,
      streamCount: 1,
      percentage: 50,
    });
  });

  // Top 贊助者一條 SQL（分組彙總 + LATERAL
  // 最新名稱），語意同舊 groupBy + 逐人 findFirst。
  it("Top 贊助者：改名不拆列、匿名不計入彙總、limit 生效", async () => {
    const streamerId = "streamer-top-pg";
    await seedStreamer(streamerId);
    const cheer = async (
      id: string,
      twitchUserId: string | null,
      userName: string | null,
      bits: number,
      isAnonymous: boolean,
      offsetDays: number
    ): Promise<void> => {
      const at = new Date(Date.now() - offsetDays * 86_400_000);
      await pg.exec(
        `INSERT INTO cheer_events
           (id, "streamerId", "twitchUserId", "userName", bits, "isAnonymous", "cheeredAt", "cheeredDate")
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamp, $7::date)`,
        [id, streamerId, twitchUserId, userName, bits, isAnonymous, at.toISOString()]
      );
    };
    // u1 改名：舊名 100 + 新名 50，顯示最新名稱、合併一列
    await cheer("top-u1-old", "u1", "OldName", 100, false, 2);
    await cheer("top-u1-new", "u1", "NewName", 50, false, 1);
    // u2 只有匿名事件：不進排行榜
    await cheer("top-u2-anon", "u2", "Anon", 9999, true, 1);
    // 無 twitchUserId：不進排行榜
    await cheer("top-null", null, "NoId", 8888, false, 1);
    // u3 無名稱：顯示 Unknown；40 天前的舊贊助在近 7 天排行不計
    await cheer("top-u3", "u3", null, 10, false, 1);
    await cheer("top-u3-old", "u3", null, 7777, false, 40);

    const service = new RevenueService();
    await expect(service.getTopSupporters(streamerId, 10, 7)).resolves.toEqual([
      { userName: "NewName", totalBits: 150, eventCount: 2 },
      { userName: "Unknown", totalBits: 10, eventCount: 1 },
    ]);
    await expect(service.getTopSupporters(streamerId, 1, 7)).resolves.toEqual([
      { userName: "NewName", totalBits: 150, eventCount: 2 },
    ]);
  });

  // CSV 匯出（cheer_events 即時聚合）與 PDF/統計
  // （cheer_daily_agg）是兩個資料來源；資料剛寫入時每日 bits 必須
  // 對得上，口徑漂移時這支先紅。兩口徑尚未統一。
  it("CSV 匯出每日 bits 與 getBitsStats 對帳一致", async () => {
    const streamerId = "streamer-csv-pg";
    await seedStreamer(streamerId);
    const cheer = async (id: string, offsetDays: number, bits: number): Promise<void> => {
      await pg.exec(
        `INSERT INTO cheer_events (id, "streamerId", bits, "cheeredAt", "cheeredDate")
         VALUES ($1, $2, $3, $4::timestamp, $5::timestamp)`,
        [id, streamerId, bits, `${dayKey(offsetDays)} 12:00:00`, `${dayKey(offsetDays)} 00:00:00`]
      );
    };
    await cheer("cheer-csv-today-1", 0, 100);
    await cheer("cheer-csv-today-2", 0, 50);
    await cheer("cheer-csv-yesterday", -1, 200);
    await pg.exec(
      `INSERT INTO subscription_snapshots
         (id, "streamerId", "snapshotDate", "tier1Count", "totalSubscribers", "estimatedRevenue")
       VALUES ($1, $2, $3::timestamp, 3, 3, 15)`,
      ["snap-csv-today", streamerId, `${dayKey(0)} 00:00:00`]
    );

    const csv = await getRevenueCsvExportData(streamerId, 7);
    const service = new RevenueService();
    const stats = await service.getBitsStats(streamerId, 7);

    expect(Object.fromEntries(csv.bitsByDate)).toEqual(
      Object.fromEntries(
        stats.map((row) => [row.date, { totalBits: row.totalBits, eventCount: row.eventCount }])
      )
    );
    expect(csv.subsByDate.get(dayKey(0))).toEqual([
      expect.objectContaining({ tier1Count: 3, totalSubscribers: 3 }),
    ]);
  });
});
