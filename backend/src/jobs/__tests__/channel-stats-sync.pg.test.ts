/**
 * 頻道每日統計 upsert raw SQL 的真 PostgreSQL 整合測試（第 6 輪審查 AEA，
 * rescore-2 #39）。
 *
 * 單元測試 mock 掉 prisma，updateDailyStatsForDay 的 set-based INSERT ...
 * ON CONFLICT("channelId", date) DO UPDATE 驗不到語意：跨午夜 session 的
 * 昨日/今日切分、恰在午夜結束不算隔天、直播中（endedAt null）不列入、
 * avgViewers 平均四捨五入、衝突更新保留 subsTotal/subsDelta、超過
 * BATCH_SIZE（20）的 VALUES 分批，都需要真 DB。Twitch API 以 mock 取代
 * （回傳同名 login，不觸發改名路徑），其餘走公開入口 execute() 真碼。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；本機 PGlite
 * socket 單底層連線，須 --runInBand，最終以 CI 為準。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("chan_stats_pg")
);

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: { getChannelInfoByIds: jest.fn() },
}));

jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: { stopListening: jest.fn().mockResolvedValue(undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { unifiedTwitchService } from "../../services/unified-twitch.service";
import { ChannelStatsSyncJob } from "../channel-stats-sync.job";

const pg = createPgTestDb("chan_stats_pg");
const getChannelInfoByIds = unifiedTwitchService.getChannelInfoByIds as jest.Mock;

const MAIN = "channel-cs-main";
const UNMONITORED = "channel-cs-unmonitored";
const BULK_COUNT = 25;

function utcDayStart(daysAgo: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
}

function at(daysAgo: number, hour: number, minute = 0): string {
  const d = utcDayStart(daysAgo);
  d.setUTCHours(hour, minute, 0, 0);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function dayKey(daysAgo: number): string {
  return utcDayStart(daysAgo).toISOString().slice(0, 10);
}

async function insertChannel(id: string, isMonitored = true): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, `login-${id}`, isMonitored]
  );
}

async function insertSession(
  id: string,
  channelId: string,
  startedAt: string,
  endedAt: string | null,
  avgViewers: number | null,
  peakViewers: number | null
): Promise<void> {
  await pg.exec(
    `INSERT INTO stream_sessions
       (id, "channelId", "startedAt", "endedAt", "avgViewers", "peakViewers", "updatedAt")
     VALUES ($1, $2, $3::timestamp, $4::timestamp, $5, $6, CURRENT_TIMESTAMP)`,
    [id, channelId, startedAt, endedAt, avgViewers, peakViewers]
  );
}

interface DailyRow {
  channelId: string;
  dateKey: string;
  streamSeconds: number;
  streamCount: number;
  avgViewers: number | null;
  peakViewers: number | null;
  subsTotal: number | null;
  subsDelta: number | null;
}

async function dailyRows(channelId: string): Promise<DailyRow[]> {
  return pg.query<DailyRow>(
    `SELECT "channelId", to_char(date, 'YYYY-MM-DD') AS "dateKey", "streamSeconds",
            "streamCount", "avgViewers", "peakViewers", "subsTotal", "subsDelta"
       FROM channel_daily_stats WHERE "channelId" = $1 ORDER BY date`,
    [channelId]
  );
}

describePg("channel-stats-sync 每日統計 upsert（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await insertChannel(MAIN);
    await insertChannel(UNMONITORED, false);
    for (let i = 0; i < BULK_COUNT; i += 1) {
      await insertChannel(`channel-cs-bulk-${i}`);
    }

    // MAIN 昨日：跨午夜場（昨日 23:00→今日 01:00）昨日段 3600 秒；
    // 恰在今日 00:00 結束的場（昨日 22:00→今日 00:00）7200 秒只算昨日；
    // 直播中場不列入；兩天前結束的場不在昨日/今日窗口。
    await insertSession("sess-cs-cross", MAIN, at(1, 23), at(0, 1), 10, 30);
    await insertSession("sess-cs-midnight-end", MAIN, at(1, 22), at(0, 0), 11, 25);
    await insertSession("sess-cs-live", MAIN, at(0, 2), null, 999, 999);
    await insertSession("sess-cs-old", MAIN, at(3, 10), at(3, 12), 50, 60);
    // 未監控頻道的昨日場：updateDailyStats 不過濾 isMonitored（現行行為）
    await insertSession("sess-cs-unmon", UNMONITORED, at(1, 10), at(1, 11), 5, 8);
    // bulk：今日各一場 30 分鐘，驗 entries 超過 BATCH_SIZE 的分批 upsert
    for (let i = 0; i < BULK_COUNT; i += 1) {
      await insertSession(
        `sess-cs-bulk-${i}`,
        `channel-cs-bulk-${i}`,
        at(0, 3),
        at(0, 3, 30),
        i,
        i + 1
      );
    }
    // MAIN 昨日既有列帶訂閱欄位：衝突更新不可洗掉 subsTotal/subsDelta
    await pg.exec(
      `INSERT INTO channel_daily_stats
         (id, "channelId", date, "streamSeconds", "streamCount", "subsTotal", "subsDelta",
          "updatedAt")
       VALUES ('cds-cs-main-yesterday', $1, $2::timestamp, 1, 1, 777, 7, CURRENT_TIMESTAMP)`,
      [MAIN, `${dayKey(1)} 00:00:00`]
    );

    getChannelInfoByIds.mockImplementation(
      async (ids: string[]) =>
        new Map(
          ids.map((twitchId) => [
            twitchId,
            { login: `login-${twitchId.replace(/^twitch-/, "")}`, isLive: false },
          ])
        )
    );
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("跨午夜切分、午夜結束不算隔天、直播中排除、衝突更新保留訂閱欄位", async () => {
    const result = await new ChannelStatsSyncJob().execute();
    // 監控頻道 = MAIN + bulk 25；未監控不進同步清單但每日統計照寫
    expect(result.synced).toBe(1 + BULK_COUNT);
    expect(result.failed).toBe(0);
    expect(result.notFound).toBe(0);
    // 昨日：MAIN + 未監控 = 2；今日：MAIN（跨午夜段）+ bulk 25 = 26
    expect(result.dailyStatsUpdated).toBe(2 + 1 + BULK_COUNT);

    const main = await dailyRows(MAIN);
    expect(main).toEqual([
      {
        channelId: MAIN,
        dateKey: dayKey(1),
        // 跨午夜昨日段 3600 + 午夜結束場 7200
        streamSeconds: 10800,
        streamCount: 2,
        // avg (10+11)/2 = 10.5 → Math.round 11；peak 取 max
        avgViewers: 11,
        peakViewers: 30,
        subsTotal: 777,
        subsDelta: 7,
      },
      {
        channelId: MAIN,
        dateKey: dayKey(0),
        // 只有跨午夜今日段 3600；午夜結束場與直播中場不計
        streamSeconds: 3600,
        streamCount: 1,
        avgViewers: 10,
        peakViewers: 30,
        subsTotal: null,
        subsDelta: null,
      },
    ]);

    expect(await dailyRows(UNMONITORED)).toEqual([
      {
        channelId: UNMONITORED,
        dateKey: dayKey(1),
        streamSeconds: 3600,
        streamCount: 1,
        avgViewers: 5,
        peakViewers: 8,
        subsTotal: null,
        subsDelta: null,
      },
    ]);

    const bulk = await pg.query<{ count: string; totalSeconds: string }>(
      `SELECT COUNT(*)::text AS count, SUM("streamSeconds")::text AS "totalSeconds"
         FROM channel_daily_stats WHERE "channelId" LIKE 'channel-cs-bulk-%'`
    );
    expect(Number(bulk[0].count)).toBe(BULK_COUNT);
    expect(Number(bulk[0].totalSeconds)).toBe(BULK_COUNT * 1800);
  });

  it("重跑冪等覆寫：session 數值修正後同列更新、不重複建列", async () => {
    await pg.exec(
      `UPDATE stream_sessions SET "avgViewers" = 20, "peakViewers" = 40
        WHERE id = 'sess-cs-cross'`
    );
    const result = await new ChannelStatsSyncJob().execute();
    expect(result.failed).toBe(0);

    const main = await dailyRows(MAIN);
    expect(main).toHaveLength(2);
    // 昨日 avg (20+11)/2 = 15.5 → 16，peak max(40, 25) = 40，訂閱欄位仍保留
    expect(main[0]).toMatchObject({ avgViewers: 16, peakViewers: 40, subsTotal: 777 });
    expect(main[1]).toMatchObject({ avgViewers: 20, peakViewers: 40 });
  });
});
