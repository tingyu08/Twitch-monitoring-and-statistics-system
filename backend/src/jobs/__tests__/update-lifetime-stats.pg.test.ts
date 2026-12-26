/**
 * update-lifetime-stats job 真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma 與 aggregator，collectStaleTargets 的 raw SQL
 * （active_dates UNION 去重、30/90 天視窗邊界 -29/-30/-89/-90、
 * streak 將斷判定）與 fresh/backfill/stale 三階段選配對、檢查點推進
 * 都驗不到語意。這支在獨立 schema 種六類配對，走公開入口
 * runLifetimeStatsUpdate(false) 真碼（aggregator、排名、摘要刷新皆真跑）：
 * fresh（daily 與 message-agg 兩來源）、backfill（檢查點缺失回看 4 天）、
 * stale-activeDays 不一致、stale-streak 將斷、完全正確配對不被碰。
 * 第二輪驗檢查點推進後 backfill/stale 不再重選、fresh 窗口內仍重跑。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；本機 PGlite
 * 單底層連線須 --runInBand（並行度 5 的配對交易在 PGlite multiplexer
 * 上序列化），最終以 CI 為準。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("lifetime_job_pg")
);

import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import {
  LIFETIME_STATS_CHECKPOINT_KEY,
  runLifetimeStatsUpdate,
} from "../update-lifetime-stats.job";

const pg = createPgTestDb("lifetime_job_pg");

function dayKey(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function insertPair(key: string): Promise<{ viewerId: string; channelId: string }> {
  const viewerId = `viewer-ljob-${key}`;
  const channelId = `channel-ljob-${key}`;
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP)`,
    [viewerId, `twitch-${viewerId}`, viewerId]
  );
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
    [channelId, `twitch-${channelId}`, `login-${channelId}`]
  );
  return { viewerId, channelId };
}

let dailySeq = 0;
async function insertDaily(
  viewerId: string,
  channelId: string,
  daysAgo: number,
  watchSeconds: number,
  updatedAtSql: string
): Promise<void> {
  dailySeq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, 'extension', ${updatedAtSql})`,
    [`daily-ljob-${dailySeq}`, viewerId, channelId, `${dayKey(daysAgo)} 00:00:00`, watchSeconds]
  );
}

async function insertAgg(
  viewerId: string,
  channelId: string,
  daysAgo: number,
  totalMessages: number,
  updatedAtSql: string
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_message_daily_aggs
       (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $5, ${updatedAtSql})`,
    [
      `agg-ljob-${viewerId}-${daysAgo}`,
      viewerId,
      channelId,
      `${dayKey(daysAgo)} 00:00:00`,
      totalMessages,
    ]
  );
}

async function insertLifetime(
  viewerId: string,
  channelId: string,
  opts: {
    active30: number;
    active90: number;
    currentStreak: number;
    longestStreak?: number;
    updatedAtSql?: string;
  }
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_lifetime_stats
       (id, "viewerId", "channelId", "activeDaysLast30", "activeDaysLast90",
        "currentStreakDays", "longestStreakDays", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, ${opts.updatedAtSql ?? "CURRENT_TIMESTAMP"})`,
    [
      `lifetime-ljob-${viewerId}`,
      viewerId,
      channelId,
      opts.active30,
      opts.active90,
      opts.currentStreak,
      opts.longestStreak ?? opts.currentStreak,
    ]
  );
}

interface LifetimeSnapshot {
  totalWatchTimeMinutes: number;
  totalMessages: number;
  activeDaysLast30: number;
  activeDaysLast90: number;
  currentStreakDays: number;
  longestStreakDays: number;
  updatedAt: string;
}

async function lifetimeOf(viewerId: string, channelId: string): Promise<LifetimeSnapshot | null> {
  const rows = await pg.query<LifetimeSnapshot>(
    `SELECT "totalWatchTimeMinutes", "totalMessages", "activeDaysLast30", "activeDaysLast90",
            "currentStreakDays", "longestStreakDays",
            to_char("updatedAt", 'YYYY-MM-DD HH24:MI:SS') AS "updatedAt"
       FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  return rows[0] ?? null;
}

async function checkpoint(): Promise<string | null> {
  const rows = await pg.query<{ value: string }>(
    `SELECT value FROM system_settings WHERE key = $1`,
    [LIFETIME_STATS_CHECKPOINT_KEY]
  );
  return rows[0]?.value ?? null;
}

describePg("update-lifetime-stats job（PostgreSQL）", () => {
  const pairs: Record<string, { viewerId: string; channelId: string }> = {};

  beforeAll(async () => {
    await pg.init();
    for (const key of [
      "fresh",
      "freshagg",
      "backfill",
      "staleactive",
      "stalestreak",
      "staleaggold",
      "staleagg30",
      "correct",
    ]) {
      pairs[key] = await insertPair(key);
    }
    const OLD = "CURRENT_TIMESTAMP - INTERVAL '10 days'";

    // fresh：daily 今日更新；freshagg：只有 message-agg 今日更新
    await insertDaily(pairs.fresh!.viewerId, pairs.fresh!.channelId, 0, 3600, "CURRENT_TIMESTAMP");
    await insertAgg(
      pairs.freshagg!.viewerId,
      pairs.freshagg!.channelId,
      0,
      12,
      "CURRENT_TIMESTAMP"
    );
    // backfill：2 天前更新（fresh 26h 窗外、檢查點缺失回看 4 天內）
    await insertDaily(
      pairs.backfill!.viewerId,
      pairs.backfill!.channelId,
      2,
      7200,
      "CURRENT_TIMESTAMP - INTERVAL '2 days'"
    );
    // stale-active：活動日 -29/-30/-89/-90 + agg 同 -29（UNION 去重）；
    // 正確 cnt30=1（-29）、cnt90=3（-29/-30/-89，-90 在窗外）；現值 99/99
    for (const daysAgo of [29, 30, 89, 90]) {
      await insertDaily(
        pairs.staleactive!.viewerId,
        pairs.staleactive!.channelId,
        daysAgo,
        600,
        OLD
      );
    }
    await insertAgg(pairs.staleactive!.viewerId, pairs.staleactive!.channelId, 29, 3, OLD);
    await insertLifetime(pairs.staleactive!.viewerId, pairs.staleactive!.channelId, {
      active30: 99,
      active90: 99,
      currentStreak: 0,
    });
    // stale-streak：活動 -5/-6/-7，activeDays 已正確（3/3），但 streak 將斷
    for (const daysAgo of [5, 6, 7]) {
      await insertDaily(
        pairs.stalestreak!.viewerId,
        pairs.stalestreak!.channelId,
        daysAgo,
        600,
        OLD
      );
    }
    await insertLifetime(pairs.stalestreak!.viewerId, pairs.stalestreak!.channelId, {
      active30: 3,
      active90: 3,
      currentStreak: 3,
    });
    // stale-agg-old：只有 -100 天的聊天聚合列（90 天窗外 counts 為 NULL，
    // LEFT JOIN 改 JOIN 會漏選，activeDays 永遠降不到 0）；存 0/1 → 0/0
    await insertAgg(pairs.staleaggold!.viewerId, pairs.staleaggold!.channelId, 100, 4, OLD);
    await insertLifetime(pairs.staleaggold!.viewerId, pairs.staleaggold!.channelId, {
      active30: 0,
      active90: 1,
      currentStreak: 0,
    });
    // stale-agg-30：只有 -30 天聚合列（UNION 的 agg 支單獨決定），
    // 存 1/1 → 0/1（只 30 天條件不一致，90 天條件單獨刪掉也抓得到）
    await insertAgg(pairs.staleagg30!.viewerId, pairs.staleagg30!.channelId, 30, 4, OLD);
    await insertLifetime(pairs.staleagg30!.viewerId, pairs.staleagg30!.channelId, {
      active30: 1,
      active90: 1,
      currentStreak: 0,
    });
    // correct：昨日活動、值全正確、updatedAt 標記 2020，不可被任何階段碰
    await insertDaily(pairs.correct!.viewerId, pairs.correct!.channelId, 1, 3600, OLD);
    await insertLifetime(pairs.correct!.viewerId, pairs.correct!.channelId, {
      active30: 1,
      active90: 1,
      currentStreak: 1,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("第一輪：fresh/backfill/stale 各選中正確配對，correct 不動，檢查點推進", async () => {
    const before = Date.now();
    const result = await runLifetimeStatsUpdate(false);
    expect(result).toEqual({ outcome: "completed", processed: 7, pairFailed: 0 });

    expect(await lifetimeOf(pairs.fresh!.viewerId, pairs.fresh!.channelId)).toMatchObject({
      totalWatchTimeMinutes: 60,
      activeDaysLast30: 1,
      activeDaysLast90: 1,
      currentStreakDays: 1,
    });
    expect(await lifetimeOf(pairs.freshagg!.viewerId, pairs.freshagg!.channelId)).toMatchObject({
      totalMessages: 12,
      activeDaysLast30: 1,
    });
    expect(await lifetimeOf(pairs.backfill!.viewerId, pairs.backfill!.channelId)).toMatchObject({
      totalWatchTimeMinutes: 120,
      activeDaysLast30: 1,
      currentStreakDays: 0,
    });
    expect(
      await lifetimeOf(pairs.staleactive!.viewerId, pairs.staleactive!.channelId)
    ).toMatchObject({
      activeDaysLast30: 1,
      activeDaysLast90: 3,
      currentStreakDays: 0,
    });
    expect(
      await lifetimeOf(pairs.stalestreak!.viewerId, pairs.stalestreak!.channelId)
    ).toMatchObject({
      activeDaysLast30: 3,
      activeDaysLast90: 3,
      currentStreakDays: 0,
      longestStreakDays: 3,
    });
    expect(
      await lifetimeOf(pairs.staleaggold!.viewerId, pairs.staleaggold!.channelId)
    ).toMatchObject({ activeDaysLast30: 0, activeDaysLast90: 0, totalMessages: 4 });
    expect(await lifetimeOf(pairs.staleagg30!.viewerId, pairs.staleagg30!.channelId)).toMatchObject(
      {
        activeDaysLast30: 0,
        activeDaysLast90: 1,
        totalMessages: 4,
      }
    );
    const correct = await lifetimeOf(pairs.correct!.viewerId, pairs.correct!.channelId);
    expect(correct).toMatchObject({
      activeDaysLast30: 1,
      currentStreakDays: 1,
      updatedAt: "2020-01-01 00:00:00",
    });

    // 受影響 viewer 的摘要被刷新建列；correct 的 viewer 不在受影響清單
    const summaries = await pg.query<{ viewerId: string }>(
      `SELECT "viewerId" FROM viewer_channel_summary ORDER BY "viewerId"`
    );
    expect(summaries.map((row) => row.viewerId)).toEqual(
      ["backfill", "fresh", "freshagg", "staleactive", "stalestreak", "staleaggold", "staleagg30"]
        .map((key) => pairs[key]!.viewerId)
        .sort()
    );

    const cp = await checkpoint();
    expect(cp).not.toBeNull();
    expect(new Date(cp!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(cp!).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("第二輪：檢查點推進後 backfill/stale 不重選，只剩 fresh 窗口配對", async () => {
    const firstCp = await checkpoint();
    const result = await runLifetimeStatsUpdate(false);
    expect(result).toEqual({ outcome: "completed", processed: 2, pairFailed: 0 });
    const secondCp = await checkpoint();
    expect(new Date(secondCp!).getTime()).toBeGreaterThanOrEqual(new Date(firstCp!).getTime());
    const correct = await lifetimeOf(pairs.correct!.viewerId, pairs.correct!.channelId);
    expect(correct?.updatedAt).toBe("2020-01-01 00:00:00");
  });

  // raw SQL 列型別以真 PG 回傳型別鎖定——MIN(date) 是 Date、
  // COUNT/SUM 是 bigint、cheer_daily_agg Int 欄是 number、SUM(bits)
  // 是 bigint、to_char 是 string。型別標錯時這裡先紅，不靠轉換掩蓋。
  it("raw 聚合列回傳型別與型別標註一致", async () => {
    const activity = parseRawRows(
      "lifetime-raw-activity",
      z.object({
        trackingStartedAt: z.date().nullable(),
        trackingDays: z.bigint(),
        activeDays: z.bigint(),
      }),
      await prisma.$queryRaw`SELECT MIN(date) AS "trackingStartedAt", COUNT(*) AS "trackingDays",
             COALESCE(SUM(CASE WHEN date >= CURRENT_DATE THEN 1 ELSE 0 END), 0) AS "activeDays"
        FROM viewer_channel_daily_stats`
    );
    expect(activity[0]!.trackingStartedAt).toBeInstanceOf(Date);
    expect(typeof activity[0]!.trackingDays).toBe("bigint");
    expect(typeof activity[0]!.activeDays).toBe("bigint");

    const bits = parseRawRows(
      "lifetime-raw-bits",
      z.object({ date: z.string(), totalBits: z.bigint(), eventCount: z.bigint() }),
      await prisma.$queryRaw`SELECT to_char("cheeredDate", 'YYYY-MM-DD') AS date,
             SUM(bits) AS "totalBits", COUNT(*) AS "eventCount"
        FROM cheer_events GROUP BY to_char("cheeredDate", 'YYYY-MM-DD')`
    );
    for (const row of bits) {
      expect(typeof row.date).toBe("string");
      expect(typeof row.totalBits).toBe("bigint");
      expect(typeof row.eventCount).toBe("bigint");
    }

    const agg = parseRawRows(
      "lifetime-raw-cheer-agg",
      z.object({ date: z.date(), totalBits: z.number(), eventCount: z.number() }),
      await prisma.$queryRaw`SELECT date, "totalBits", "eventCount" FROM cheer_daily_agg LIMIT 1`
    );
    for (const row of agg) {
      expect(row.date).toBeInstanceOf(Date);
      expect(typeof row.totalBits).toBe("number");
      expect(typeof row.eventCount).toBe("number");
    }
  });
});
