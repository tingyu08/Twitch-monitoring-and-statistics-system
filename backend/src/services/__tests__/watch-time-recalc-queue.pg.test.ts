/**
 * watch-time 重算待辦持久化與 lifetime 只升同步的
 * 真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，驗證不到：flush 交易內 INSERT 待辦、
 * 重算交易內 DELETE 待辦（含 extension/不合資格/無訊息提早 return）、
 * 補撈的年齡與 7 天界線、清除標記時 lifetime 只升不降。這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("watch_queue_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { ViewerMessageRepository } from "../viewer-message.repository";
import { updateViewerWatchTime } from "../watch-time.service";
import type { ParsedMessage } from "../../utils/message-parser";

const pg = createPgTestDb("watch_queue_pg");

const CHANNEL_ID = "channel-queue-pg";
const CHANNEL_NAME = "queuepgchannel";

// 昨天 UTC：已關閉日且在補撈 7 天界線內
function dayOffset(daysAgo: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
}
function dayKey(daysAgo: number): string {
  return dayOffset(daysAgo).toISOString().slice(0, 10);
}
function at(daysAgo: number, hour: number, minute = 0): string {
  const d = dayOffset(daysAgo);
  d.setUTCHours(hour, minute, 0, 0);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

async function insertViewer(id: string, paused = false): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "collectionPaused", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP - interval '30 days', 2, $4, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, id, paused]
  );
}

async function insertDaily(
  viewerId: string,
  daysAgo: number,
  watchSeconds: number,
  source: string,
  messageCount = 0
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", source, "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, CURRENT_TIMESTAMP)`,
    [
      `daily-${viewerId}-${daysAgo}`,
      viewerId,
      CHANNEL_ID,
      `${dayKey(daysAgo)} 00:00:00`,
      watchSeconds,
      messageCount,
      source,
    ]
  );
}

async function insertMessage(viewerId: string, id: string, daysAgo: number, hour: number) {
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
     VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
    [id, `dedup-${id}`, viewerId, CHANNEL_ID, at(daysAgo, hour)]
  );
}

async function insertQueueRow(viewerId: string, daysAgo: number, createdMinutesAgo = 0) {
  await pg.exec(
    `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date, "createdAt")
     VALUES ($1, $2, $3::date, CURRENT_TIMESTAMP - ($4::integer * interval '1 minute'))`,
    [viewerId, CHANNEL_ID, dayKey(daysAgo), createdMinutesAgo]
  );
}

async function queueRowCount(viewerId: string): Promise<number> {
  const rows = await pg.query<{ count: number }>(
    `SELECT COUNT(*)::integer AS count FROM watch_time_recalc_queue WHERE "viewerId" = $1`,
    [viewerId]
  );
  return rows[0]!.count;
}

async function dailyRow(
  viewerId: string,
  daysAgo: number
): Promise<{ watchSeconds: number; source: string } | null> {
  const rows = await pg.query<{ watchSeconds: number; source: string }>(
    `SELECT "watchSeconds", source FROM viewer_channel_daily_stats
      WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
    [viewerId, CHANNEL_ID, `${dayKey(daysAgo)} 00:00:00`]
  );
  return rows[0] ?? null;
}

describePg("watch-time 重算待辦持久化（PostgreSQL，WN）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-channel-queue-pg', $2, CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, CHANNEL_NAME]
    );
    // 覆蓋昨日留言時段的場次：無場次日推算為 0，本檔多案預期
    // 重算後 watchSeconds > 0
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
       VALUES ('session-queue-pg', $1, $2::timestamp, $3::timestamp, CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, at(1, 9), at(1, 12)]
    );
  });
  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("訊息 flush 同 tx 落待辦，重算同 tx 刪待辦並只升同步 lifetime", async () => {
    const viewer = "viewer-queue-flush";
    await insertViewer(viewer);
    const repo = new ViewerMessageRepository();
    const msg = (id: string, hour: number): ParsedMessage => ({
      twitchUserId: `twitch-${viewer}`,
      displayName: viewer,
      messageText: "hello",
      messageType: "CHAT",
      timestamp: new Date(`${at(1, hour)}Z`),
      badges: null,
      emotes: null,
      bits: 0,
      twitchMessageId: id,
    });
    await repo.saveMessage(CHANNEL_NAME, msg("queue-msg-1", 10));
    await repo.saveMessage(CHANNEL_NAME, msg("queue-msg-2", 11));
    await repo.flushPendingMessages();

    // flush 後待辦在 DB、daily 是 0 秒 chat 列、lifetime 0 分
    expect(await queueRowCount(viewer)).toBe(1);
    expect(await dailyRow(viewer, 1)).toEqual({ watchSeconds: 0, source: "chat" });

    const ok = await updateViewerWatchTime(viewer, CHANNEL_ID, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);
    expect(await queueRowCount(viewer)).toBe(0);
    const daily = await dailyRow(viewer, 1);
    expect(daily?.source).toBe("message");
    expect(daily?.watchSeconds).toBeGreaterThan(0);
    // lifetime 當天同步到 FLOOR(SUM/60)，不等每日 job
    const lifetime = await pg.query<{ totalWatchTimeMinutes: number }>(
      `SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      [viewer, CHANNEL_ID]
    );
    expect(lifetime[0]!.totalWatchTimeMinutes).toBe(Math.floor((daily?.watchSeconds ?? 0) / 60));
  });

  it("extension 日無訊息與不合資格者的待辦都會刪除、不動既有列", async () => {
    const extViewer = "viewer-queue-ext";
    await insertViewer(extViewer);
    await insertDaily(extViewer, 1, 5000, "extension");
    await insertQueueRow(extViewer, 1);
    await updateViewerWatchTime(extViewer, CHANNEL_ID, dayOffset(1), { allowOverwrite: true });
    expect(await queueRowCount(extViewer)).toBe(0);
    expect(await dailyRow(extViewer, 1)).toEqual({ watchSeconds: 5000, source: "extension" });

    const pausedViewer = "viewer-queue-paused";
    await insertViewer(pausedViewer, true);
    await insertQueueRow(pausedViewer, 1);
    await updateViewerWatchTime(pausedViewer, CHANNEL_ID, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(await queueRowCount(pausedViewer)).toBe(0);
    expect(await dailyRow(pausedViewer, 1)).toBeNull();
  });

  it("無訊息日的待辦刪除且不建 daily 列", async () => {
    const viewer = "viewer-queue-empty";
    await insertViewer(viewer);
    await insertQueueRow(viewer, 1);
    const ok = await updateViewerWatchTime(viewer, CHANNEL_ID, dayOffset(1), {
      allowOverwrite: true,
    });
    expect(ok).toBe(true);
    expect(await queueRowCount(viewer)).toBe(0);
    expect(await dailyRow(viewer, 1)).toBeNull();
  });

  it("新實例補撈遺留待辦續跑；超過 7 天界線的不載入", async () => {
    const viewer = "viewer-queue-resume";
    await insertViewer(viewer);
    await insertMessage(viewer, "resume-msg-1", 1, 10);
    await insertMessage(viewer, "resume-msg-2", 1, 11);
    await insertDaily(viewer, 1, 0, "chat", 2);
    // createdAt 2 分鐘前：超過 60 秒補撈年齡門檻
    await insertQueueRow(viewer, 1, 2);

    const oldViewer = "viewer-queue-old";
    await insertViewer(oldViewer);
    await insertQueueRow(oldViewer, 10, 2);

    const repo = new ViewerMessageRepository();
    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();

    expect(await queueRowCount(viewer)).toBe(0);
    const daily = await dailyRow(viewer, 1);
    expect(daily?.source).toBe("message");
    expect(daily?.watchSeconds).toBeGreaterThan(0);
    // 10 天前的待辦不載入（清除標記保護已過期），留待 retention 清理
    expect(await queueRowCount(oldViewer)).toBe(1);
  });

  it("清除標記日 lifetime 只升不降：偏高不下降、落後補回", async () => {
    const viewer = "viewer-queue-clear";
    await insertViewer(viewer);
    await insertMessage(viewer, "clear-msg-1", 1, 10);
    await insertDaily(viewer, 1, 7200, "message", 1);
    await pg.exec(
      `INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt")
       VALUES ('marker-queue', $1, $2, $3::timestamptz)`,
      [viewer, CHANNEL_ID, `${at(1, 1)}+00`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
       VALUES ('lifetime-queue-clear', $1, $2, 999, CURRENT_TIMESTAMP)`,
      [viewer, CHANNEL_ID]
    );

    await updateViewerWatchTime(viewer, CHANNEL_ID, dayOffset(1), { allowOverwrite: true });
    let rows = await pg.query<{ totalWatchTimeMinutes: number }>(
      `SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1`,
      [viewer]
    );
    // SUM(daily)/60 = 120 < 999，只升同步不下降（§5-2 已定案取較大）
    expect(rows[0]!.totalWatchTimeMinutes).toBe(999);

    await pg.exec(
      `UPDATE viewer_channel_lifetime_stats SET "totalWatchTimeMinutes" = 0 WHERE "viewerId" = $1`,
      [viewer]
    );
    await updateViewerWatchTime(viewer, CHANNEL_ID, dayOffset(1), { allowOverwrite: true });
    rows = await pg.query<{ totalWatchTimeMinutes: number }>(
      `SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1`,
      [viewer]
    );
    expect(rows[0]!.totalWatchTimeMinutes).toBe(120);
  });
});
