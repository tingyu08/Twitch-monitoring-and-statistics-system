/**
 * 熱力圖查詢的真 PostgreSQL 整合測試（第 6 輪審查 VM，TEST-1）。
 *
 * 單元測試 mock 掉 prisma，buildHeatmapFromSessionsSql 的 recursive CTE
 * 小時切分、channel_hourly_stats 聚合表 persist/load 與場次 updatedAt
 * 失效判斷都驗不到語意。這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設
 * postgres:17 service），在獨立 schema 重放 migrations 建表，走公開入口
 * getStreamerHeatmap。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("heatmap_pg")
);

import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import {
  getHeatmapSqlFallbackCountForTests,
  getStreamerHeatmap,
  resetHeatmapWarnThrottleForTests,
} from "../streamer.service";

const pg = createPgTestDb("heatmap_pg");

const STREAMER_ID = "streamer-heatmap-pg";
const CHANNEL_ID = "channel-heatmap-pg";

// 某天 UTC 某時刻（timestamp 字串，session TimeZone=UTC）
function at(daysAgo: number, hour: number, minute = 0): Date {
  const d = new Date();
  d.setUTCHours(hour, minute, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
}
function ts(daysAgo: number, hour: number, minute = 0): string {
  return at(daysAgo, hour, minute).toISOString().replace("T", " ").slice(0, 19);
}

async function insertSession(
  id: string,
  channelId: string,
  startedAt: string,
  durationSeconds: number | null,
  endedAt: string | null
): Promise<void> {
  await pg.exec(
    `INSERT INTO stream_sessions
       (id, "channelId", "startedAt", "endedAt", "durationSeconds", "updatedAt")
     VALUES ($1, $2, $3::timestamp, $4::timestamp, $5, CURRENT_TIMESTAMP)`,
    [id, channelId, startedAt, endedAt, durationSeconds]
  );
}

function cellValue(
  data: Array<{ dayOfWeek: number; hour: number; value: number }>,
  daysAgo: number,
  hour: number
): number {
  const dayOfWeek = at(daysAgo, 0).getUTCDay();
  const cell = data.find((c) => c.dayOfWeek === dayOfWeek && c.hour === hour);
  expect(cell).toBeDefined();
  return cell!.value;
}

describePg("熱力圖 getStreamerHeatmap（PostgreSQL）", () => {
  beforeAll(async () => {
    // AEN（#45）：歸零 fallback 計數，之後每條主路徑斷言計數仍為 0，
    // 主 SQL 壞掉改走 JS fallback（數值相同）時本檔會紅而非假綠。
    resetHeatmapWarnThrottleForTests();
    // 雙保險：fallback/聚合失敗都會 warn，spy 斷言全程無 StreamerHeatmap 警告
    jest.spyOn(logger, "warn");
    await pg.init();
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ($1, 'twitch-streamer-heatmap-pg', 'HeatmapPg', CURRENT_TIMESTAMP)`,
      [STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", "updatedAt")
       VALUES ($1, 'twitch-channel-heatmap-pg', 'heatmappgchannel', $2, CURRENT_TIMESTAMP),
              ('channel-heatmap-other', 'twitch-channel-heatmap-other', 'heatmapother',
               NULL, CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, STREAMER_ID]
    );
    // 昨天 10:30 起 90 分鐘：10 時 0.5、11 時 1.0
    await insertSession("session-heatmap-1", CHANNEL_ID, ts(1, 10, 30), 5400, ts(1, 12, 0));
    // 前天 23:30 起 60 分鐘跨午夜：前天 23 時 0.5、昨天 0 時 0.5
    await insertSession("session-heatmap-2", CHANNEL_ID, ts(2, 23, 30), 3600, ts(1, 0, 30));
    // 10 天前 10:00 起 60 分鐘：7d 不含、30d 含
    await insertSession("session-heatmap-old", CHANNEL_ID, ts(10, 10, 0), 3600, ts(10, 11, 0));
    // duration 為 null / 0 與其他頻道的場次不計
    await insertSession("session-heatmap-null", CHANNEL_ID, ts(1, 15, 0), null, ts(1, 16, 0));
    await insertSession("session-heatmap-zero", CHANNEL_ID, ts(1, 16, 0), 0, ts(1, 16, 0));
    await insertSession(
      "session-heatmap-other",
      "channel-heatmap-other",
      ts(1, 10, 30),
      7200,
      ts(1, 12, 30)
    );
  });

  afterAll(async () => {
    const heatmapWarns = (logger.warn as jest.Mock).mock.calls.filter(
      (call) => call[0] === "StreamerHeatmap"
    );
    expect(heatmapWarns).toEqual([]);
    jest.restoreAllMocks();
    await pg.teardown(prisma);
  });

  it("7d：recursive CTE 依小時切分（含跨午夜），範圍外與無效場次排除，聚合表落盤", async () => {
    const heatmap = await getStreamerHeatmap(STREAMER_ID, "7d");

    expect(heatmap.range).toBe("7d");
    expect(heatmap.data).toHaveLength(7 * 24);
    expect(cellValue(heatmap.data, 1, 10)).toBe(0.5);
    expect(cellValue(heatmap.data, 1, 11)).toBe(1);
    expect(cellValue(heatmap.data, 2, 23)).toBe(0.5);
    expect(cellValue(heatmap.data, 1, 0)).toBe(0.5);
    expect(cellValue(heatmap.data, 1, 15)).toBe(0);
    expect(cellValue(heatmap.data, 1, 16)).toBe(0);
    // 10 天前場次的星期/小時格在 7d 內沒有其他場次時為 0（與昨天同星期才可能非 0，
    // 10 天前與 3 天前同星期，本測試 3 天前無場次）
    expect(cellValue(heatmap.data, 10, 10)).toBe(0);
    // ABN：max/min 已移除合約，改驗非零 cells 全集（比極值更強）
    const nonzero = heatmap.data
      .map((cell) => cell.value)
      .filter((value) => value > 0)
      .sort((a, b) => a - b);
    expect(nonzero).toEqual([0.5, 0.5, 0.5, 1]);

    const persisted = await pg.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM channel_hourly_stats
        WHERE "channelId" = $1 AND "range" = '7d'`,
      [CHANNEL_ID]
    );
    expect(Number(persisted[0].count)).toBe(7 * 24);
    expect(getHeatmapSqlFallbackCountForTests()).toBe(0);
  });

  it("聚合表命中直接回傳；新結束場次使聚合失效並重算", async () => {
    // 把聚合表改成可辨識值並拉新 updatedAt，場次 updatedAt 拉舊，確保走聚合路徑
    await pg.exec(
      `UPDATE stream_sessions SET "updatedAt" = CURRENT_TIMESTAMP - INTERVAL '2 hours'
        WHERE "channelId" = $1`,
      [CHANNEL_ID]
    );
    await pg.exec(
      `UPDATE channel_hourly_stats
          SET "totalHours" = 9.9, "updatedAt" = CURRENT_TIMESTAMP - INTERVAL '1 minute'
        WHERE "channelId" = $1 AND "range" = '7d' AND "dayOfWeek" = $2 AND hour = 10`,
      [CHANNEL_ID, at(1, 0).getUTCDay()]
    );
    await pg.exec(
      `UPDATE channel_hourly_stats
          SET "updatedAt" = CURRENT_TIMESTAMP - INTERVAL '1 minute'
        WHERE "channelId" = $1 AND "range" = '7d'`,
      [CHANNEL_ID]
    );

    const cached = await getStreamerHeatmap(STREAMER_ID, "7d");
    expect(cellValue(cached.data, 1, 10)).toBe(9.9);

    // 新場次昨天 14:00 起 60 分鐘（updatedAt 為現在，晚於聚合）→ 失效重算
    await insertSession("session-heatmap-3", CHANNEL_ID, ts(1, 14, 0), 3600, ts(1, 15, 0));
    const recomputed = await getStreamerHeatmap(STREAMER_ID, "7d");
    expect(cellValue(recomputed.data, 1, 10)).toBe(0.5);
    expect(cellValue(recomputed.data, 1, 14)).toBe(1);
    expect(getHeatmapSqlFallbackCountForTests()).toBe(0);
  });

  it("30d 含 10 天前場次；未知 streamer 回空資料", async () => {
    const heatmap = await getStreamerHeatmap(STREAMER_ID, "30d");
    expect(heatmap.data).toHaveLength(7 * 24);
    // 10 天前 10 時 1.0；若與昨天同星期會再加 0.5（10 天前與 3 天前同星期，
    // 昨天是不同星期），故恰為 1
    expect(cellValue(heatmap.data, 10, 10)).toBe(1);
    expect(cellValue(heatmap.data, 1, 11)).toBe(1);

    const empty = await getStreamerHeatmap("streamer-heatmap-missing", "30d");
    expect(empty).toEqual({
      range: "30d",
      data: [],
    });
    expect(getHeatmapSqlFallbackCountForTests()).toBe(0);
  });
});
