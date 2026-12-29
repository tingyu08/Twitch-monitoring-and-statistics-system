/**
 * watch-time 重算資格條件 raw SQL 的真 PostgreSQL 整合測試。
 *
 * lifetime-watchtime.pg.test.ts 已覆蓋合格 viewer 的推算/下修/上修；
 * 本檔補 updateViewerWatchTime 開頭的資格 FOR SHARE 查詢四個排除條件
 * （collectionPaused / isAnonymized / consentedAt null /
 * collectDailyWatchTime=false）與同 tx 的 watch_time_recalc_queue
 * 刪除：不合格者不寫 daily/lifetime/summary，但待辦仍須刪除（否則
 * 補撈無限重排），且只刪本 viewer/channel/date 的待辦。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；本機 PGlite
 * 須 --runInBand，CI 為準。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("wt_elig_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { updateViewerWatchTime } from "../watch-time.service";

const pg = createPgTestDb("wt_elig_pg");
const CHANNEL = "channel-wt-elig";
const OTHER_CHANNEL = "channel-wt-elig-other";

function dayOffset(daysAgo: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
}

function dayKey(daysAgo: number): string {
  return dayOffset(daysAgo).toISOString().slice(0, 10);
}

interface CaseSeed {
  key: string;
  paused?: boolean;
  anonymized?: boolean;
  consented?: boolean;
  collectDaily?: boolean;
  eligible: boolean;
}

const CASES: CaseSeed[] = [
  { key: "eligible", eligible: true },
  { key: "paused", paused: true, eligible: false },
  { key: "anonymized", anonymized: true, eligible: false },
  { key: "noconsent", consented: false, eligible: false },
  { key: "collectoff", collectDaily: false, eligible: false },
  { key: "collecton", collectDaily: true, eligible: true },
];

describePg("watch-time 重算資格（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, $2, 'login-wt-elig', CURRENT_TIMESTAMP)`,
      [CHANNEL, `twitch-${CHANNEL}`]
    );
    // 覆蓋昨日 10:00 留言的場次：無場次日推算為 0，合格者預期
    // 900 秒須有場次
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
       VALUES ('session-wt-elig', $1, $2::timestamp, $3::timestamp, CURRENT_TIMESTAMP)`,
      [CHANNEL, `${dayKey(1)} 09:00:00`, `${dayKey(1)} 11:00:00`]
    );
    for (const seed of CASES) {
      const viewerId = `viewer-wt-elig-${seed.key}`;
      await pg.exec(
        `INSERT INTO viewers
           (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "collectionPaused",
            "isAnonymized", "updatedAt")
         VALUES ($1, $2, $3, $4::timestamp, 2, $5, $6, CURRENT_TIMESTAMP)`,
        [
          viewerId,
          `twitch-${viewerId}`,
          viewerId,
          seed.consented === false ? null : `${dayKey(30)} 00:00:00`,
          seed.paused ?? false,
          seed.anonymized ?? false,
        ]
      );
      if (seed.collectDaily !== undefined) {
        await pg.exec(
          `INSERT INTO viewer_privacy_consents
             (id, "viewerId", "collectDailyWatchTime", "updatedAt")
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
          [`consent-wt-elig-${seed.key}`, viewerId, seed.collectDaily]
        );
      }
      // 昨日 10:00 一則訊息：合格者推算 5+10=15 分鐘（900 秒）
      await pg.exec(
        `INSERT INTO viewer_channel_messages
           (id, "messageDedupKey", "viewerId", "channelId", "messageType",
            timestamp)
         VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
        [
          `msg-wt-elig-${seed.key}`,
          `dedup-wt-elig-${seed.key}`,
          viewerId,
          CHANNEL,
          `${dayKey(1)} 10:00:00`,
        ]
      );
      // 本日待辦 + 前日待辦（只刪本日）
      await pg.exec(
        `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
         VALUES ($1, $2, $3::date), ($1, $2, $4::date)`,
        [viewerId, CHANNEL, dayKey(1), dayKey(2)]
      );
      // 既有 lifetime/summary 哨兵值：不合格者不可被同步改動
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
         VALUES ($1, $2, $3, 7, CURRENT_TIMESTAMP)`,
        [`lifetime-wt-elig-${seed.key}`, viewerId, CHANNEL]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_summary
           ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
            "totalWatchMin", "updatedAt")
         VALUES ($1, $2, 'login-wt-elig', 'Elig', '', false, 7, CURRENT_TIMESTAMP)`,
        [viewerId, CHANNEL]
      );
    }
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it.each(CASES.map((seed) => [seed.key, seed] as const))(
    "%s：資格判定、待辦刪除範圍與寫入守衛",
    async (_key, seed) => {
      const viewerId = `viewer-wt-elig-${seed.key}`;
      const ok = await updateViewerWatchTime(viewerId, CHANNEL, dayOffset(1), {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);

      const queue = await pg.query<{ dateKey: string }>(
        `SELECT to_char(date, 'YYYY-MM-DD') AS "dateKey" FROM watch_time_recalc_queue
          WHERE "viewerId" = $1 ORDER BY date`,
        [viewerId]
      );
      expect(queue).toEqual([{ dateKey: dayKey(2) }]);

      const daily = await pg.query<{ watchSeconds: number; messageCount: number; source: string }>(
        `SELECT "watchSeconds", "messageCount", source FROM viewer_channel_daily_stats
          WHERE "viewerId" = $1 AND "channelId" = $2`,
        [viewerId, CHANNEL]
      );
      const totals = await pg.query<{ lifetime: number; summary: number }>(
        `SELECT (SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats
                  WHERE "viewerId" = $1 AND "channelId" = $2) AS lifetime,
                (SELECT "totalWatchMin" FROM viewer_channel_summary
                  WHERE "viewerId" = $1 AND "channelId" = $2) AS summary`,
        [viewerId, CHANNEL]
      );
      if (seed.eligible) {
        expect(daily).toEqual([{ watchSeconds: 900, messageCount: 1, source: "message" }]);
        // 只升同步：FLOOR(900/60)=15 > 哨兵 7
        expect(totals).toEqual([{ lifetime: 15, summary: 15 }]);
      } else {
        expect(daily).toEqual([]);
        expect(totals).toEqual([{ lifetime: 7, summary: 7 }]);
      }
    }
  );

  it("旁觀隔離：同 viewer 別頻道與別 viewer 同頻道不被重算/刪待辦誤傷", async () => {
    const viewerId = "viewer-wt-elig-eligible";
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, $2, 'login-wt-elig-other', CURRENT_TIMESTAMP)`,
      [OTHER_CHANNEL, `twitch-${OTHER_CHANNEL}`]
    );
    // 同 viewer 別頻道：訊息、daily/lifetime/summary 哨兵、待辦
    await pg.exec(
      `INSERT INTO viewer_channel_messages
         (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
       VALUES ('msg-wt-elig-other-chan', 'dedup-wt-elig-other-chan', $1, $2, 'CHAT',
               $3::timestamp)`,
      [viewerId, OTHER_CHANNEL, `${dayKey(1)} 10:00:00`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
       VALUES ('daily-wt-elig-other-chan', $1, $2, $3::timestamp, 111, 'chat',
               CURRENT_TIMESTAMP)`,
      [viewerId, OTHER_CHANNEL, `${dayKey(1)} 00:00:00`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
       VALUES ('lifetime-wt-elig-other-chan', $1, $2, 7, CURRENT_TIMESTAMP)`,
      [viewerId, OTHER_CHANNEL]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
          "totalWatchMin", "updatedAt")
       VALUES ($1, $2, 'login-wt-elig-other', 'Elig', '', false, 7, CURRENT_TIMESTAMP)`,
      [viewerId, OTHER_CHANNEL]
    );
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
       VALUES ($1, $2, $3::date)`,
      [viewerId, OTHER_CHANNEL, dayKey(1)]
    );
    // 別 viewer 同頻道同日待辦
    const bystander = "viewer-wt-elig-bystander";
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
       VALUES ($1, $2, $1, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP)`,
      [bystander, `twitch-${bystander}`]
    );
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
       VALUES ($1, $2, $3::date)`,
      [bystander, CHANNEL, dayKey(1)]
    );

    const ok = await updateViewerWatchTime(viewerId, CHANNEL, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);

    const otherDaily = await pg.query<{ watchSeconds: number }>(
      `SELECT "watchSeconds" FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      [viewerId, OTHER_CHANNEL]
    );
    expect(otherDaily).toEqual([{ watchSeconds: 111 }]);
    const queue = await pg.query<{ viewerId: string; channelId: string }>(
      `SELECT "viewerId", "channelId" FROM watch_time_recalc_queue
        WHERE date = $1::date ORDER BY "viewerId", "channelId"`,
      [dayKey(1)]
    );
    // 本 viewer 本頻道待辦已刪（前案），別頻道與別 viewer 的待辦保留
    expect(queue).toEqual([
      { viewerId: bystander, channelId: CHANNEL },
      { viewerId, channelId: OTHER_CHANNEL },
    ]);
  });

  it("下修同步只動本配對：別頻道/別 viewer 的 lifetime/summary 不動", async () => {
    const viewerId = "viewer-wt-elig-downward";
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
       VALUES ($1, $2, $1, CURRENT_TIMESTAMP - interval '30 days', 2, CURRENT_TIMESTAMP)`,
      [viewerId, `twitch-${viewerId}`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_messages
         (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
       VALUES ('msg-wt-elig-downward', 'dedup-wt-elig-downward', $1, $2, 'CHAT',
               $3::timestamp)`,
      [viewerId, CHANNEL, `${dayKey(1)} 10:00:00`]
    );
    // 既有 daily 3600 秒（偏高），重算 900 秒 → 下修，總量同步為 15
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
       VALUES ('daily-wt-elig-downward', $1, $2, $3::timestamp, 3600, 'message',
               CURRENT_TIMESTAMP)`,
      [viewerId, CHANNEL, `${dayKey(1)} 00:00:00`]
    );
    for (const [v, c] of [
      [viewerId, CHANNEL],
      [viewerId, OTHER_CHANNEL],
      ["viewer-wt-elig-bystander", CHANNEL],
    ] as const) {
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
         VALUES ($1, $2, $3, 100, CURRENT_TIMESTAMP)
         ON CONFLICT ("viewerId", "channelId") DO UPDATE
           SET "totalWatchTimeMinutes" = 100`,
        [`lifetime-wt-down-${v}-${c}`, v, c]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_summary
           ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
            "totalWatchMin", "updatedAt")
         VALUES ($1, $2, 'login', 'Elig', '', false, 100, CURRENT_TIMESTAMP)
         ON CONFLICT ("viewerId", "channelId") DO UPDATE SET "totalWatchMin" = 100`,
        [v, c]
      );
    }

    const ok = await updateViewerWatchTime(viewerId, CHANNEL, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);

    const totals = await pg.query<{
      viewerId: string;
      channelId: string;
      lifetime: number;
      summary: number;
    }>(
      `SELECT l."viewerId", l."channelId", l."totalWatchTimeMinutes" AS lifetime,
              s."totalWatchMin" AS summary
         FROM viewer_channel_lifetime_stats l
         JOIN viewer_channel_summary s
           ON s."viewerId" = l."viewerId" AND s."channelId" = l."channelId"
        WHERE l."totalWatchTimeMinutes" IN (15, 100)
        ORDER BY l."viewerId", l."channelId"`
    );
    expect(totals).toContainEqual({
      viewerId,
      channelId: CHANNEL,
      lifetime: 15,
      summary: 15,
    });
    expect(totals).toContainEqual({
      viewerId,
      channelId: OTHER_CHANNEL,
      lifetime: 100,
      summary: 100,
    });
    expect(totals).toContainEqual({
      viewerId: "viewer-wt-elig-bystander",
      channelId: CHANNEL,
      lifetime: 100,
      summary: 100,
    });
  });

  it("每日開關同日關→開：關閉期間訊息不補進，舊推算不下修", async () => {
    const viewerId = "viewer-wt-elig-daily-bound";
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
       VALUES ($1, $2, $1, CURRENT_TIMESTAMP - interval '30 days', 2, CURRENT_TIMESTAMP)`,
      [viewerId, `twitch-${viewerId}`]
    );
    // 昨日 10:30 重開每日開關；10:25 訊息在關閉期間、10:41 在重開後
    await pg.exec(
      `INSERT INTO viewer_privacy_consents
         (id, "viewerId", "collectDailyWatchTime", "dailyWatchTimeResumedAt", "updatedAt")
       VALUES ($1, $2, true, $3::timestamp, CURRENT_TIMESTAMP)`,
      [`consent-${viewerId}`, viewerId, `${dayKey(1)} 10:30:00`]
    );
    for (const [id, time] of [
      ["msg-daily-bound-closed", "10:25:00"],
      ["msg-daily-bound-open", "10:41:00"],
    ] as const) {
      await pg.exec(
        `INSERT INTO viewer_channel_messages
           (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
         VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
        [id, `dedup-${id}`, viewerId, CHANNEL, `${dayKey(1)} ${time}`]
      );
    }
    // 關閉前已算好的推算 960 秒
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", "estimatedWatchSeconds",
          source, "updatedAt")
       VALUES ($1, $2, $3, $4::timestamp, 960, 960, 'message', CURRENT_TIMESTAMP)`,
      [`daily-${viewerId}`, viewerId, CHANNEL, `${dayKey(1)} 00:00:00`]
    );

    const ok = await updateViewerWatchTime(viewerId, CHANNEL, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);
    // 只計 10:41 一則：10:36-10:51 共 900 秒，低於舊推算 960，
    // 以 GREATEST 保留。關閉期間的 10:25 若被補進，段首早於
    // 每日界線不受其夾，10:20-10:35 共 900 秒照計，合計 1800
    // 而超過 960。本案例驗訊息排除與不下修，不驗起點夾界線
    // （見 watch-time.service.test.ts）。
    const rows = await pg.query<{ watchSeconds: number; estimatedWatchSeconds: number }>(
      `SELECT "watchSeconds", "estimatedWatchSeconds" FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      [viewerId, CHANNEL]
    );
    expect(rows).toEqual([{ watchSeconds: 960, estimatedWatchSeconds: 960 }]);
  });

  it("暫停恢復同日重算：界線前合法推算保留，界線後回推夾界線", async () => {
    const viewerId = "viewer-wt-elig-resume-bound";
    // 昨日 10:40 恢復收集；界線前 09:30-10:20 每 10 分鐘一則，
    // 界線後 10:42 一則。場次 09:00-11:00 已在 beforeAll 建好。
    await pg.exec(
      `INSERT INTO viewers
         (id, "twitchUserId", "displayName", "consentedAt", "consentVersion",
          "collectionResumedAt", "updatedAt")
       VALUES ($1, $2, $1, CURRENT_TIMESTAMP - interval '30 days', 2,
               $3::timestamp, CURRENT_TIMESTAMP)`,
      [viewerId, `twitch-${viewerId}`, `${dayKey(1)} 10:40:00`]
    );
    const times = [
      "09:30:00",
      "09:40:00",
      "09:50:00",
      "10:00:00",
      "10:10:00",
      "10:20:00",
      "10:42:00",
    ];
    for (const [index, time] of times.entries()) {
      await pg.exec(
        `INSERT INTO viewer_channel_messages
           (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
         VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
        [
          `msg-resume-bound-${index}`,
          `dedup-msg-resume-bound-${index}`,
          viewerId,
          CHANNEL,
          `${dayKey(1)} ${time}`,
        ]
      );
    }
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
       VALUES ($1, $2, $3, 7, CURRENT_TIMESTAMP)`,
      [`lifetime-${viewerId}`, viewerId, CHANNEL]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
          "totalWatchMin", "updatedAt")
       VALUES ($1, $2, 'login-wt-elig', 'Elig', '', false, 7, CURRENT_TIMESTAMP)`,
      [viewerId, CHANNEL]
    );

    const ok = await updateViewerWatchTime(viewerId, CHANNEL, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);
    // 界線前段 09:25-10:30 共 3900 秒保留，界線後段起點夾
    // 10:40、終點 10:52 共 720 秒，合計 4620 秒；lifetime 與
    // summary 同步到 77 分鐘，不被界線抹掉下修。
    const daily = await pg.query<{ watchSeconds: number; messageCount: number }>(
      `SELECT "watchSeconds", "messageCount" FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      [viewerId, CHANNEL]
    );
    expect(daily).toEqual([{ watchSeconds: 4620, messageCount: 7 }]);
    const totals = await pg.query<{ lifetime: number; summary: number }>(
      `SELECT (SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats
                WHERE "viewerId" = $1 AND "channelId" = $2) AS lifetime,
              (SELECT "totalWatchMin" FROM viewer_channel_summary
                WHERE "viewerId" = $1 AND "channelId" = $2) AS summary`,
      [viewerId, CHANNEL]
    );
    expect(totals).toEqual([{ lifetime: 77, summary: 77 }]);
  });
});
