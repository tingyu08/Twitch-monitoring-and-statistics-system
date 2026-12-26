/**
 * 清除訊息 raw SQL 的真 PostgreSQL 整合測試（第 6 輪審查 ADV，rescore-2 #39）。
 *
 * viewer-summary-privacy.pg.test.ts 已在真 PG 跑過兩種清除的基本路徑；
 * 本檔補它沒斷言的：預刪分批 DELETE 頻道條件、marker 7 天清理方向、
 * DISTINCT ON 每配對最新列觸碰（分組與順序）、export_jobs 失效範圍
 * 與刪檔、旁觀者不動。這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設
 * postgres:17 service），在獨立 schema 重放 migrations 建表，走
 * clearMessageData 真碼路徑（只 mock 快取失效——post-commit 副作用）。
 * 本機可用 PGlite socket server 驗證（--runInBand；單底層連線，
 * FOR UPDATE 互斥驗不到，最終以 CI postgres:17 為準）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("msg_clear_pg")
);

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn(async () => undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { clearMessageData } from "../message-clear.service";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const pg = createPgTestDb("msg_clear_pg");

const VIEWER_ID = "viewer-clear-pg";
const VIEWER2_ID = "viewer-clear2-pg";
const OTHER_ID = "viewer-clear-other-pg";
const CHANNEL_ID = "channel-clear-a-pg";
const OTHER_CHANNEL_ID = "channel-clear-b-pg";
const PAST = "2026-01-01 00:00:00";

let seq = 0;
async function insertMessage(viewerId: string, channelId: string): Promise<void> {
  seq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageText", "messageType", "timestamp")
     VALUES ($1, $2, $3, $4, 'hi', 'CHAT', CURRENT_TIMESTAMP)`,
    [`msg-clear-${seq}`, `dedup-clear-${seq}`, viewerId, channelId]
  );
}

async function insertAgg(viewerId: string, channelId: string): Promise<void> {
  seq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_message_daily_aggs
       (id, "viewerId", "channelId", date, "totalMessages", "updatedAt")
     VALUES ($1, $2, $3, '2026-06-01 00:00:00'::timestamp, 5, CURRENT_TIMESTAMP)`,
    [`agg-clear-${seq}`, viewerId, channelId]
  );
}

async function insertLifetime(
  viewerId: string,
  channelId: string,
  watchMinutes: number,
  sessions: number
): Promise<void> {
  seq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_lifetime_stats
       (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalSessions",
        "totalMessages", "totalChatMessages", "totalSubscriptions", "totalCheers",
        "totalBits", "messagePercentile", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, 10, 8, 1, 1, 100, 55.5, CURRENT_TIMESTAMP)`,
    [`life-clear-${seq}`, viewerId, channelId, watchMinutes, sessions]
  );
}

async function insertDaily(
  id: string,
  viewerId: string,
  channelId: string,
  date: string,
  watchSeconds: number,
  messageCount: number,
  emoteCount: number
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", "emoteCount",
        "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, $8::timestamp)`,
    [id, viewerId, channelId, date, watchSeconds, messageCount, emoteCount, PAST]
  );
}

async function insertSummary(
  viewerId: string,
  channelId: string,
  messageCount: number
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_summary
       ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
        "messageCount", "updatedAt")
     VALUES ($1, $2, 'clearpg', 'ClearPg', '', false, $3, CURRENT_TIMESTAMP)`,
    [viewerId, channelId, messageCount]
  );
}

describePg("clearMessageData（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ($1, 'twitch-clear-pg', 'ClearPg', CURRENT_TIMESTAMP),
              ($2, 'twitch-clear2-pg', 'Clear2Pg', CURRENT_TIMESTAMP),
              ($3, 'twitch-clear-other-pg', 'ClearOtherPg', CURRENT_TIMESTAMP)`,
      [VIEWER_ID, VIEWER2_ID, OTHER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-chan-clear-pg', 'clearpg', CURRENT_TIMESTAMP),
              ($2, 'twitch-chan-clear-other-pg', 'clearotherpg', CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(
      `TRUNCATE TABLE viewer_channel_messages, viewer_channel_message_daily_aggs,
         viewer_channel_lifetime_stats, viewer_channel_daily_stats,
         viewer_channel_summary, export_jobs, viewer_message_clear_markers`
    );
  });

  it("scoped 清除：只清目標頻道、衍生統計歸零/刪除、marker 與 export 失效範圍正確", async () => {
    await insertMessage(VIEWER_ID, CHANNEL_ID);
    await insertMessage(VIEWER_ID, CHANNEL_ID);
    await insertMessage(VIEWER_ID, OTHER_CHANNEL_ID);
    await insertMessage(OTHER_ID, CHANNEL_ID);
    await insertAgg(VIEWER_ID, CHANNEL_ID);
    await insertAgg(VIEWER_ID, OTHER_CHANNEL_ID);
    await insertLifetime(VIEWER_ID, CHANNEL_ID, 120, 3);
    await insertLifetime(VIEWER_ID, OTHER_CHANNEL_ID, 60, 2);
    // daily：純聊天列刪、watch>0 計數歸零、最新列（計數本來就 0）被
    // DISTINCT ON 觸碰 updatedAt、非最新 0 計數列不動
    // 純聊天列是最新列：先刪它、再碰次新的零計數列，順序反了就碰錯列
    await insertDaily("daily-old-zero", VIEWER_ID, CHANNEL_ID, "2026-06-02 00:00:00", 100, 0, 0);
    await insertDaily("daily-mid", VIEWER_ID, CHANNEL_ID, "2026-06-03 00:00:00", 100, 3, 2);
    await insertDaily("daily-latest", VIEWER_ID, CHANNEL_ID, "2026-06-04 00:00:00", 100, 0, 0);
    await insertDaily("daily-pure-chat", VIEWER_ID, CHANNEL_ID, "2026-06-05 00:00:00", 0, 5, 0);
    await insertDaily(
      "daily-other-chan",
      VIEWER_ID,
      OTHER_CHANNEL_ID,
      "2026-06-04 00:00:00",
      0,
      7,
      0
    );
    await insertSummary(VIEWER_ID, CHANNEL_ID, 9);
    await insertSummary(VIEWER_ID, OTHER_CHANNEL_ID, 8);
    const exportFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "adv-clear-")),
      "export-done.zip"
    );
    fs.writeFileSync(exportFile, "zip");
    await pg.exec(
      `INSERT INTO export_jobs (id, "viewerId", status, "downloadPath")
       VALUES ('export-done', $1, 'completed', $3),
              ('export-processing', $1, 'processing', NULL),
              ('export-pending', $1, 'pending', NULL),
              ('export-other', $2, 'completed', '/nonexistent-adv/export-other.zip')`,
      [VIEWER_ID, OTHER_ID, exportFile]
    );
    await pg.exec(
      `INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt", "createdAt")
       VALUES ('marker-8d', $1, NULL, clock_timestamp() - INTERVAL '8 days', clock_timestamp()),
              ('marker-6d', $1, NULL, clock_timestamp() - INTERVAL '6 days', clock_timestamp()),
              ('marker-other-old', $2, NULL, clock_timestamp() - INTERVAL '30 days', clock_timestamp())`,
      [VIEWER_ID, OTHER_ID]
    );

    const result = await clearMessageData(VIEWER_ID, CHANNEL_ID);
    expect(result).toEqual({ messages: 2, aggregations: 1 });
    expect(fs.existsSync(exportFile)).toBe(false);

    const msgs = await pg.query<{ viewerId: string; channelId: string }>(
      `SELECT "viewerId", "channelId" FROM viewer_channel_messages ORDER BY "viewerId"`
    );
    expect(msgs).toEqual([
      { viewerId: OTHER_ID, channelId: CHANNEL_ID },
      { viewerId: VIEWER_ID, channelId: OTHER_CHANNEL_ID },
    ]);
    const aggs = await pg.query<{ channelId: string }>(
      `SELECT "channelId" FROM viewer_channel_message_daily_aggs`
    );
    expect(aggs).toEqual([{ channelId: OTHER_CHANNEL_ID }]);

    const lifetimes = await pg.query<Record<string, unknown>>(
      `SELECT "channelId", "totalWatchTimeMinutes", "totalMessages", "totalChatMessages",
              "totalSubscriptions", "totalCheers", "totalBits", "messagePercentile"
       FROM viewer_channel_lifetime_stats ORDER BY "channelId"`
    );
    expect(lifetimes).toEqual([
      {
        channelId: CHANNEL_ID,
        totalWatchTimeMinutes: 120,
        totalMessages: 0,
        totalChatMessages: 0,
        totalSubscriptions: 0,
        totalCheers: 0,
        totalBits: 0,
        messagePercentile: 0,
      },
      {
        channelId: OTHER_CHANNEL_ID,
        totalWatchTimeMinutes: 60,
        totalMessages: 10,
        totalChatMessages: 8,
        totalSubscriptions: 1,
        totalCheers: 1,
        totalBits: 100,
        messagePercentile: 55.5,
      },
    ]);

    const dailies = await pg.query<Record<string, unknown>>(
      `SELECT id, "messageCount", "emoteCount",
              to_char("updatedAt", 'YYYY-MM-DD') AS "updatedDay"
       FROM viewer_channel_daily_stats ORDER BY id`
    );
    expect(dailies).toEqual([
      {
        id: "daily-latest",
        messageCount: 0,
        emoteCount: 0,
        updatedDay: expect.not.stringMatching("2026-01-01"),
      },
      {
        id: "daily-mid",
        messageCount: 0,
        emoteCount: 0,
        updatedDay: expect.not.stringMatching("2026-01-01"),
      },
      { id: "daily-old-zero", messageCount: 0, emoteCount: 0, updatedDay: "2026-01-01" },
      { id: "daily-other-chan", messageCount: 7, emoteCount: 0, updatedDay: "2026-01-01" },
    ]);

    const summaries = await pg.query<{ channelId: string; messageCount: number }>(
      `SELECT "channelId", "messageCount" FROM viewer_channel_summary ORDER BY "channelId"`
    );
    expect(summaries).toEqual([
      { channelId: CHANNEL_ID, messageCount: 0 },
      { channelId: OTHER_CHANNEL_ID, messageCount: 8 },
    ]);

    // export 失效是 viewer 全域（不分頻道）：completed/processing 失效、
    // pending 與他人不動
    const exports_ = await pg.query<Record<string, unknown>>(
      `SELECT id, status, "downloadPath" FROM export_jobs ORDER BY id`
    );
    expect(exports_).toEqual([
      { id: "export-done", status: "expired", downloadPath: null },
      {
        id: "export-other",
        status: "completed",
        downloadPath: "/nonexistent-adv/export-other.zip",
      },
      { id: "export-pending", status: "pending", downloadPath: null },
      { id: "export-processing", status: "expired", downloadPath: null },
    ]);

    // marker：8 天前刪、6 天前留、他人舊 marker 不動、新 marker 兩筆帶頻道
    const markers = await pg.query<{ id: string; viewerId: string; channelId: string | null }>(
      `SELECT id, "viewerId", "channelId" FROM viewer_message_clear_markers ORDER BY id`
    );
    expect(markers.filter((m) => m.id.startsWith("marker-"))).toEqual([
      { id: "marker-6d", viewerId: VIEWER_ID, channelId: null },
      { id: "marker-other-old", viewerId: OTHER_ID, channelId: null },
    ]);
    const fresh = markers.filter((m) => !m.id.startsWith("marker-"));
    expect(fresh).toHaveLength(2);
    expect(fresh.every((m) => m.viewerId === VIEWER_ID && m.channelId === CHANNEL_ID)).toBe(true);
  });

  it("unscoped 清除：兩頻道全清、零 watch lifetime 列刪、他人不動", async () => {
    await insertMessage(VIEWER2_ID, CHANNEL_ID);
    await insertMessage(VIEWER2_ID, OTHER_CHANNEL_ID);
    await insertMessage(OTHER_ID, CHANNEL_ID);
    await insertAgg(VIEWER2_ID, CHANNEL_ID);
    await insertAgg(VIEWER2_ID, OTHER_CHANNEL_ID);
    await insertLifetime(VIEWER2_ID, CHANNEL_ID, 0, 0);
    await insertLifetime(VIEWER2_ID, OTHER_CHANNEL_ID, 30, 1);
    await insertSummary(VIEWER2_ID, CHANNEL_ID, 4);
    await insertSummary(VIEWER2_ID, OTHER_CHANNEL_ID, 6);
    // DISTINCT ON 分組：兩頻道各一新一舊零計數列，兩最新列都要被碰；
    // other viewer 同頻道更新的列不可被碰（viewer 條件）
    await insertDaily("daily-u-a-old", VIEWER2_ID, CHANNEL_ID, "2026-06-01 00:00:00", 100, 0, 0);
    await insertDaily("daily-u-a-new", VIEWER2_ID, CHANNEL_ID, "2026-06-03 00:00:00", 100, 0, 0);
    await insertDaily(
      "daily-u-b-old",
      VIEWER2_ID,
      OTHER_CHANNEL_ID,
      "2026-06-02 00:00:00",
      100,
      0,
      0
    );
    await insertDaily(
      "daily-u-b-new",
      VIEWER2_ID,
      OTHER_CHANNEL_ID,
      "2026-06-04 00:00:00",
      100,
      0,
      0
    );
    await insertDaily("daily-u-other", OTHER_ID, CHANNEL_ID, "2026-06-05 00:00:00", 100, 0, 0);

    const result = await clearMessageData(VIEWER2_ID);
    expect(result).toEqual({ messages: 2, aggregations: 2 });

    const msgs = await pg.query<{ viewerId: string }>(
      `SELECT "viewerId" FROM viewer_channel_messages`
    );
    expect(msgs).toEqual([{ viewerId: OTHER_ID }]);
    const lifetimes = await pg.query<Record<string, unknown>>(
      `SELECT "channelId", "totalMessages" FROM viewer_channel_lifetime_stats`
    );
    expect(lifetimes).toEqual([{ channelId: OTHER_CHANNEL_ID, totalMessages: 0 }]);
    const summaries = await pg.query<{ messageCount: number }>(
      `SELECT "messageCount" FROM viewer_channel_summary ORDER BY "channelId"`
    );
    expect(summaries).toEqual([{ messageCount: 0 }, { messageCount: 0 }]);
    const markers = await pg.query<{ channelId: string | null }>(
      `SELECT "channelId" FROM viewer_message_clear_markers WHERE "viewerId" = $1`,
      [VIEWER2_ID]
    );
    expect(markers).toHaveLength(2);
    expect(markers.every((m) => m.channelId === null)).toBe(true);
    const dailies = await pg.query<{ id: string; updatedDay: string }>(
      `SELECT id, to_char("updatedAt", 'YYYY-MM-DD') AS "updatedDay"
       FROM viewer_channel_daily_stats ORDER BY id`
    );
    const touched = dailies.filter((d) => d.updatedDay !== "2026-01-01").map((d) => d.id);
    expect(touched).toEqual(["daily-u-a-new", "daily-u-b-new"]);
  });
});
