/**
 * 實況主總覽與時間序列 raw SQL 的真 PostgreSQL 整合測試。
 *
 * summary 聚合與 day/week 兩條序列 SQL（::date 分組、
 * date_trunc('week')、週下界對齊週一、endedAt IS NOT NULL）以前
 * 只有 mock 測試；bucket 日期型別、cutoff 邊界含當天、未結束場次
 * 誤計這類錯誤要真資料列才驗得到。這支在 TEST_POSTGRES_URL 有設定
 * 時才執行（CI 已設 postgres:17 service），在獨立 schema 重放
 * migrations 建表（只 mock 快取——直跑被測函式本體）。
 * 本機可用 PGlite socket server 驗證（--runInBand，最終以 CI 為準）。
 *
 * 日期凍結在 2026-06-17（週三）12:00Z：7d 日視窗自 06-11 起，
 * 週 bucket 為 06-08 與 06-15。SQL 本身不用 now()，凍結 JS Date
 * 即足夠；計時器全數 doNotFake，pg driver 不受影響。
 */

jest.mock("../../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../../test-helpers/pg-test-db") as typeof import("../../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("streamer_summary_pg");
});

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn((_key: string, fn: () => Promise<unknown>) => fn()),
  },
}));

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { getStreamerSummary, getStreamerTimeSeries } from "../streamer-summary.service";

const pg = createPgTestDb("streamer_summary_pg");

async function insertSession(
  id: string,
  channelId: string,
  startedAt: string,
  durationSeconds: number | null,
  ended: boolean
): Promise<void> {
  await pg.exec(
    `INSERT INTO stream_sessions
       (id, "channelId", "startedAt", "endedAt", "durationSeconds", "updatedAt")
     VALUES ($1, $2, $3::timestamp, $4::timestamp, $5, CURRENT_TIMESTAMP)`,
    [id, channelId, startedAt, ended ? startedAt : null, durationSeconds]
  );
}

describePg("streamer summary/time series raw SQL（真 PostgreSQL）", () => {
  beforeAll(async () => {
    jest.useFakeTimers({
      now: new Date("2026-06-17T12:00:00.000Z"),
      doNotFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "queueMicrotask",
        "hrtime",
        "nextTick",
        "performance",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
      ],
    });
    await pg.init();
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('ts-streamer', 'ts-streamer-tw', 'Ts', CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO channels
         (id, "streamerId", "twitchChannelId", "channelName", "updatedAt")
       VALUES
         ('ts-channel', 'ts-streamer', 'tw-ts', 'ts', CURRENT_TIMESTAMP),
         ('ts-other-channel', NULL, 'tw-ts-other', 'other', CURRENT_TIMESTAMP)`
    );
    // 邊界場次：週下界前一秒（兩視圖皆不計）、週一下界整點（只計週）、
    // 日下界整點、週日深夜、週一整點、duration 為 null 的已結束場次、
    // 未結束場次（不計）、別頻道場次（不計）
    await insertSession("ts-before-week", "ts-channel", "2026-06-07 23:59:59", 3600, true);
    await insertSession("ts-week-start", "ts-channel", "2026-06-08 00:00:00", 3600, true);
    await insertSession("ts-day-start", "ts-channel", "2026-06-11 00:00:00", 1800, true);
    await insertSession("ts-sunday", "ts-channel", "2026-06-14 23:30:00", 1800, true);
    await insertSession("ts-monday", "ts-channel", "2026-06-15 00:00:00", 3600, true);
    await insertSession("ts-null-duration", "ts-channel", "2026-06-16 12:00:00", null, true);
    await insertSession("ts-live", "ts-channel", "2026-06-16 13:00:00", 9999, false);
    await insertSession("ts-other", "ts-other-channel", "2026-06-16 12:00:00", 7200, true);
  });

  afterAll(async () => {
    jest.useRealTimers();
    await pg.teardown(prisma);
  });

  it("day 粒度：cutoff 整點計入、每日 bucket 聚合、零填補", async () => {
    const result = await getStreamerTimeSeries("ts-streamer", "7d", "day");

    expect(result.data.map((point) => point.date)).toEqual([
      "2026-06-11",
      "2026-06-12",
      "2026-06-13",
      "2026-06-14",
      "2026-06-15",
      "2026-06-16",
      "2026-06-17",
    ]);
    const byDate = new Map(result.data.map((point) => [point.date, point]));
    expect(byDate.get("2026-06-11")).toMatchObject({ totalHours: 0.5, sessionCount: 1 });
    expect(byDate.get("2026-06-14")).toMatchObject({ totalHours: 0.5, sessionCount: 1 });
    expect(byDate.get("2026-06-15")).toMatchObject({ totalHours: 1, sessionCount: 1 });
    expect(byDate.get("2026-06-16")).toMatchObject({ totalHours: 0, sessionCount: 1 });
    expect(result.data.reduce((sum, point) => sum + point.sessionCount, 0)).toBe(4);
  });

  it("week 粒度：下界對齊週一，週一下界整點計入該週", async () => {
    const result = await getStreamerTimeSeries("ts-streamer", "7d", "week");

    expect(result.data).toEqual([
      { date: "2026-06-08", totalHours: 2, sessionCount: 3 },
      { date: "2026-06-15", totalHours: 1, sessionCount: 2 },
    ]);
  });

  it("summary 與日序列同窗加總一致", async () => {
    const summary = await getStreamerSummary("ts-streamer", "7d");
    const daily = await getStreamerTimeSeries("ts-streamer", "7d", "day");

    expect(summary.totalStreamSessions).toBe(4);
    expect(summary.totalStreamHours).toBe(2);
    expect(summary.avgStreamDurationMinutes).toBe(30);
    expect(daily.data.reduce((sum, point) => sum + point.sessionCount, 0)).toBe(
      summary.totalStreamSessions
    );
  });

  it("查無頻道回空資料（佔位值路徑）", async () => {
    const result = await getStreamerTimeSeries("ts-missing", "7d", "day");
    expect(result.data).toEqual([]);
    const summary = await getStreamerSummary("ts-missing", "7d");
    expect(summary.totalStreamSessions).toBe(0);
  });
});
