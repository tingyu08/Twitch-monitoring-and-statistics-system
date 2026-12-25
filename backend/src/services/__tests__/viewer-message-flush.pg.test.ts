/**
 * 訊息 flush 三組 upsert + 每日重算的真 PostgreSQL 整合測試（第 6 輪審查 UI）。
 *
 * 單元測試 mock 掉 prisma，驗證不到 INSERT ... ON CONFLICT 的累加語意；
 * 這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，走公開入口 saveMessage /
 * flushPendingMessages / rebuildDailyMessageAggs。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("flush_pg")
);

import { prisma } from "../../db/prisma";
import { rebuildDailyMessageAggs } from "../../jobs/aggregate-daily-messages.job";
import type { ParsedMessage } from "../../utils/message-parser";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { ViewerMessageRepository } from "../viewer-message.repository";

const pg = createPgTestDb("flush_pg");

const VIEWER_ID = "viewer-flush-pg";
const TWITCH_USER_ID = "twitch-flush-pg";
const CHANNEL_ID = "channel-flush-pg";
const CHANNEL_NAME = "flushpgchannel";

// 前天 UTC：確定是已關閉日（rebuild 只接受已關閉日），且在原始訊息保留期內
const dayStart = new Date();
dayStart.setUTCHours(0, 0, 0, 0);
dayStart.setUTCDate(dayStart.getUTCDate() - 2);
const dayKey = dayStart.toISOString().slice(0, 10);

function at(hour: number, minute: number): Date {
  return new Date(dayStart.getTime() + (hour * 60 + minute) * 60_000);
}

function message(overrides: Partial<ParsedMessage>): ParsedMessage {
  return {
    twitchUserId: TWITCH_USER_ID,
    displayName: "FlushPg",
    messageText: "hello",
    messageType: "CHAT",
    timestamp: at(10, 0),
    badges: null,
    emotes: null,
    bits: 0,
    ...overrides,
  };
}

// 帶 twitchMessageId：dedup key 只依 id+類型，不受本機快取狀態影響（RT）
const batch1: ParsedMessage[] = [
  message({
    twitchMessageId: "msg-chat-1",
    messageText: "chat-1",
    timestamp: at(10, 0),
    emotes: ["Kappa"],
  }),
  message({
    twitchMessageId: "msg-chat-2",
    messageText: "chat-2",
    timestamp: at(10, 1),
    emotes: ["Kappa", "PogChamp"],
  }),
  message({
    twitchMessageId: "msg-cheer-1",
    messageText: "cheer-1",
    messageType: "CHEER",
    timestamp: at(10, 2),
    bits: 100,
  }),
  message({
    twitchMessageId: "msg-sub-1",
    messageText: "sub-1",
    messageType: "SUBSCRIPTION",
    timestamp: at(10, 3),
  }),
];

const batch2: ParsedMessage[] = [
  message({ twitchMessageId: "msg-chat-3", messageText: "chat-3", timestamp: at(11, 0) }),
  message({
    twitchMessageId: "msg-cheer-2",
    messageText: "cheer-2",
    messageType: "CHEER",
    timestamp: at(11, 1),
    bits: 50,
  }),
];

interface AggRow {
  totalMessages: number;
  chatMessages: number;
  subscriptions: number;
  cheers: number;
  giftSubs: number;
  raids: number;
  totalBits: number;
}

async function aggRow(): Promise<AggRow> {
  const rows = await pg.query<AggRow>(
    `SELECT "totalMessages", "chatMessages", subscriptions, cheers,
            "giftSubs", raids, "totalBits"
       FROM viewer_channel_message_daily_aggs
      WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
    [VIEWER_ID, CHANNEL_ID, `${dayKey} 00:00:00`]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function dailyRow(): Promise<{ messageCount: number; emoteCount: number }> {
  const rows = await pg.query<{ messageCount: number; emoteCount: number }>(
    `SELECT "messageCount", "emoteCount" FROM viewer_channel_daily_stats
      WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
    [VIEWER_ID, CHANNEL_ID, `${dayKey} 00:00:00`]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function lifetimeRow(): Promise<Record<string, unknown>> {
  const rows = await pg.query<Record<string, unknown>>(
    `SELECT "totalMessages", "totalChatMessages", "totalSubscriptions",
            "totalCheers", "totalBits", "firstWatchedAt", "lastWatchedAt"
       FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [VIEWER_ID, CHANNEL_ID]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function messageCount(): Promise<number> {
  const rows = await pg.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM viewer_channel_messages WHERE "viewerId" = $1`,
    [VIEWER_ID]
  );
  return Number(rows[0].count);
}

async function flushBatch(repo: ViewerMessageRepository, batch: ParsedMessage[]): Promise<void> {
  for (const msg of batch) {
    await repo.saveMessage(CHANNEL_NAME, msg);
  }
  await repo.flushPendingMessages();
}

describePg("訊息 flush + 每日重算（PostgreSQL）", () => {
  const repo = new ViewerMessageRepository();

  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "updatedAt")
       VALUES ($1, $2, 'FlushPg', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [VIEWER_ID, TWITCH_USER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-channel-flush-pg', $2, CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, CHANNEL_NAME]
    );
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("第一批落地：三表建立，lifetime 新列 first/lastWatchedAt 為 NULL", async () => {
    await flushBatch(repo, batch1);

    expect(await messageCount()).toBe(4);
    expect(await aggRow()).toEqual({
      totalMessages: 4,
      chatMessages: 2,
      subscriptions: 1,
      cheers: 1,
      giftSubs: 0,
      raids: 0,
      totalBits: 100,
    });
    expect(await dailyRow()).toEqual({ messageCount: 4, emoteCount: 3 });
    expect(await lifetimeRow()).toEqual({
      totalMessages: 4,
      totalChatMessages: 2,
      totalSubscriptions: 1,
      totalCheers: 1,
      totalBits: 100,
      firstWatchedAt: null,
      lastWatchedAt: null,
    });
  });

  it("第二批正確相加（ON CONFLICT 累加，不是取代）", async () => {
    await flushBatch(repo, batch2);

    expect(await messageCount()).toBe(6);
    expect(await aggRow()).toEqual({
      totalMessages: 6,
      chatMessages: 3,
      subscriptions: 1,
      cheers: 2,
      giftSubs: 0,
      raids: 0,
      totalBits: 150,
    });
    expect(await dailyRow()).toEqual({ messageCount: 6, emoteCount: 3 });
    expect(await lifetimeRow()).toMatchObject({
      totalMessages: 6,
      totalChatMessages: 3,
      totalCheers: 2,
      totalBits: 150,
      firstWatchedAt: null,
      lastWatchedAt: null,
    });
  });

  it("重送同一批（新實例、無記憶體 fingerprint）：DB dedup 擋下，三表不變", async () => {
    const before = {
      agg: await aggRow(),
      daily: await dailyRow(),
      lifetime: await lifetimeRow(),
    };

    await flushBatch(new ViewerMessageRepository(), batch1);

    expect(await messageCount()).toBe(6);
    expect(await aggRow()).toEqual(before.agg);
    expect(await dailyRow()).toEqual(before.daily);
    expect(await lifetimeRow()).toEqual(before.lifetime);
  });

  it("rebuildDailyMessageAggs 以原始表 replace，與 flush 累加值相同且重跑不變", async () => {
    const expected = await aggRow();
    // 先把聚合列弄壞，證明 rebuild 是重算取代、不是再累加一次
    await pg.exec(
      `UPDATE viewer_channel_message_daily_aggs SET "totalMessages" = 999, "totalBits" = 999
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      [VIEWER_ID, CHANNEL_ID]
    );

    const first = await rebuildDailyMessageAggs(dayStart, dayStart);
    expect(first).toEqual({ processedDays: 1, insertedRows: 1 });
    expect(await aggRow()).toEqual(expected);

    // VY（PERF-2）：已一致時 diff 跳過、不寫入，變更列數為 0，
    // 列的 updatedAt 不被空更新刷新（lifetime 增量窗口不被灌滿）
    const second = await rebuildDailyMessageAggs(dayStart, dayStart);
    expect(second).toEqual({ processedDays: 1, insertedRows: 0 });
    expect(await aggRow()).toEqual(expected);
  });
});
