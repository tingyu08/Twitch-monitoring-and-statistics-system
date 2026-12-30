/**
 * 每日訊息聚合 raw SQL 的真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，replaceDay 的 diff / 孤兒刪除 / INSERT ...
 * ON CONFLICT ... WHERE IS DISTINCT FROM 條件寫反（邊界含/不含、
 * totalBits 只算 CHEER、匿名 viewer 排除、無變化列被空更新）都驗不到。
 * 這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17
 * service），在獨立 schema 重放 migrations 建表，走公開
 * rebuildDailyMessageAggs 真碼路徑（不動水印、不碰排程時間；日期取
 * UTC 今日-5，必已關閉且在 90 天保留期內，且避開 advisory lock key
 * 只看日期、與用今日-2 的 viewer-message-flush pg 測試跨午夜撞鎖）。本機可用 PGlite socket
 * server 驗證（--runInBand；單底層連線，advisory lock 互斥驗不到，
 * 最終以 CI postgres:17 為準）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("agg_daily_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { buildDailyAggDiffSql, rebuildDailyMessageAggs } from "../aggregate-daily-messages.job";

const mismatchRowSchema = z.object({ mismatch: z.boolean() });

const pg = createPgTestDb("agg_daily_pg");

const VIEWER_A = "viewer-agg-a-pg";
const VIEWER_B = "viewer-agg-b-pg";
const VIEWER_ANON = "viewer-agg-anon-pg";
const VIEWER_D = "viewer-agg-d-pg";
const VIEWER_E1 = "viewer-agg-e1-pg";
const VIEWER_E2 = "viewer-agg-e2-pg";
const CHANNEL_ID = "channel-agg-pg";
const OTHER_CHANNEL_ID = "channel-agg-other-pg";
const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayStart(daysAgo: number): Date {
  const d = new Date(Date.now() - daysAgo * DAY_MS);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

const DAY = utcDayStart(5);
const NEXT_DAY = new Date(DAY.getTime() + DAY_MS);

let msgSeq = 0;
async function insertMessage(
  viewerId: string,
  channelId: string,
  messageType: string,
  timestamp: Date,
  bitsAmount: number | null = null
): Promise<void> {
  msgSeq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageType",
        "timestamp", "bitsAmount")
     VALUES ($1, $2, $3, $4, $5, $6::timestamp, $7)`,
    [
      `msg-agg-${msgSeq}`,
      `dedup-agg-${msgSeq}`,
      viewerId,
      channelId,
      messageType,
      timestamp.toISOString(),
      bitsAmount,
    ]
  );
}

async function insertAgg(
  id: string,
  viewerId: string,
  channelId: string,
  date: Date,
  counts: Partial<Record<string, number>> = {}
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_message_daily_aggs
       (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", subscriptions,
        cheers, "giftSubs", raids, "totalBits", "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, $8, $9, $10, $11,
             '2026-01-01 00:00:00'::timestamp)`,
    [
      id,
      viewerId,
      channelId,
      date.toISOString(),
      counts.totalMessages ?? 0,
      counts.chatMessages ?? 0,
      counts.subscriptions ?? 0,
      counts.cheers ?? 0,
      counts.giftSubs ?? 0,
      counts.raids ?? 0,
      counts.totalBits ?? 0,
    ]
  );
}

interface AggRow {
  id: string;
  viewerId: string;
  channelId: string;
  day: string;
  totalMessages: number;
  chatMessages: number;
  subscriptions: number;
  cheers: number;
  giftSubs: number;
  raids: number;
  totalBits: number | null;
  updatedDay: string;
}

async function aggRows(): Promise<AggRow[]> {
  return pg.query<AggRow>(
    `SELECT id, "viewerId", "channelId", to_char(date, 'YYYY-MM-DD') AS day,
            "totalMessages", "chatMessages", subscriptions, cheers, "giftSubs", raids,
            "totalBits", to_char("updatedAt", 'YYYY-MM-DD') AS "updatedDay"
     FROM viewer_channel_message_daily_aggs ORDER BY "viewerId", "channelId", day`
  );
}

describePg("aggregate-daily-messages replaceDay（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "isAnonymized", "updatedAt")
       VALUES ($1, 'twitch-agg-a', 'AggA', false, CURRENT_TIMESTAMP),
              ($2, 'twitch-agg-b', 'AggB', false, CURRENT_TIMESTAMP),
              ($3, 'DELETED_USER_agg', 'Deleted', true, CURRENT_TIMESTAMP),
              ($4, 'twitch-agg-d', 'AggD', false, CURRENT_TIMESTAMP),
              ($5, 'twitch-agg-e1', 'AggE1', false, CURRENT_TIMESTAMP),
              ($6, 'twitch-agg-e2', 'AggE2', false, CURRENT_TIMESTAMP)`,
      [VIEWER_A, VIEWER_B, VIEWER_ANON, VIEWER_D, VIEWER_E1, VIEWER_E2]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-chan-agg', 'aggpg', CURRENT_TIMESTAMP),
              ($2, 'twitch-chan-agg-other', 'aggotherpg', CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(`TRUNCATE TABLE viewer_channel_messages, viewer_channel_message_daily_aggs`);
  });

  it("邊界/型別/bits/匿名/孤兒/無變化列：逐欄正確且第二次重建 diff 跳過", async () => {
    const at = (offsetMs: number): Date => new Date(DAY.getTime() + offsetMs);
    // A 當日：邊界含 dayStart、不含 dayEnd 與前一日；各型別一則
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", at(0));
    await insertMessage(VIEWER_A, CHANNEL_ID, "SUBSCRIPTION", at(60_000), 999);
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHEER", at(120_000), 100);
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHEER", at(180_000), null);
    await insertMessage(VIEWER_A, CHANNEL_ID, "GIFT_SUBSCRIPTION", at(240_000));
    await insertMessage(VIEWER_A, CHANNEL_ID, "RAID", at(300_000));
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", at(-1000));
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", at(DAY_MS));
    // B 當日兩則 CHAT，預種正確 agg（修正路徑下不可被空更新）
    await insertMessage(VIEWER_B, CHANNEL_ID, "CHAT", at(360_000));
    await insertMessage(VIEWER_B, CHANNEL_ID, "CHAT", at(420_000));
    await insertAgg("agg-b-correct", VIEWER_B, CHANNEL_ID, DAY, {
      totalMessages: 2,
      chatMessages: 2,
    });
    // 匿名 viewer 有訊息 + 殘留 agg：agg 刪、不重建
    await insertMessage(VIEWER_ANON, CHANNEL_ID, "CHAT", at(480_000));
    await insertAgg("agg-anon-stale", VIEWER_ANON, CHANNEL_ID, DAY, {
      totalMessages: 1,
      chatMessages: 1,
    });
    // A 另一頻道孤兒 agg（當日無訊息、只有 dayEnd 訊息）刪；同頻道次日與
    // 舊日子的 agg 不動。這兩列須放在當日無訊息的頻道，刪除少了日期
    // 條件才會被當成孤兒刪掉；舊日子的原始訊息已過保留期，刪了救不回來
    await insertMessage(VIEWER_A, OTHER_CHANNEL_ID, "CHAT", at(DAY_MS));
    await insertAgg("agg-a-orphan", VIEWER_A, OTHER_CHANNEL_ID, DAY, { totalMessages: 7 });
    await insertAgg("agg-a-next-day", VIEWER_A, OTHER_CHANNEL_ID, NEXT_DAY, { totalMessages: 3 });
    await insertAgg("agg-a-old-day", VIEWER_A, OTHER_CHANNEL_ID, utcDayStart(120), {
      totalMessages: 8,
    });
    // D 當日無訊息只有孤兒 agg（鎖 viewer 的 UNION 後半漏掉就刪不到）；
    // VIEWER_E1 唯一訊息在 dayStart 且無 agg（鎖查詢邊界寫反就建不到）；
    // VIEWER_E2 唯一訊息在 dayStart 且 agg 正確（孤兒刪除邊界寫反會刪掉重建、id 變）
    await insertAgg("agg-d-orphan", VIEWER_D, CHANNEL_ID, DAY, { totalMessages: 4 });
    await insertMessage(VIEWER_E1, CHANNEL_ID, "CHAT", at(0));
    await insertMessage(VIEWER_E2, CHANNEL_ID, "CHAT", at(0));
    await insertAgg("agg-e2-boundary", VIEWER_E2, CHANNEL_ID, DAY, {
      totalMessages: 1,
      chatMessages: 1,
    });

    const first = await rebuildDailyMessageAggs(DAY, DAY);
    expect(first.processedDays).toBe(1);
    // 刪 3（匿名殘列、VIEWER_A 孤兒、VIEWER_D 孤兒）+ 寫 2（VIEWER_A、VIEWER_E1）；VIEWER_B/VIEWER_E2 一致不寫
    expect(first.insertedRows).toBe(5);
    const diffAfterFirst = parseRawRows(
      "daily-agg-diff",
      mismatchRowSchema,
      await prisma.$queryRaw(buildDailyAggDiffSql(DAY))
    );
    expect(diffAfterFirst[0]!.mismatch).toBe(false);

    const rows = await aggRows();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const aRow = rows.find((r) => r.viewerId === VIEWER_A && r.channelId === CHANNEL_ID);
    expect(aRow).toMatchObject({
      day: DAY.toISOString().slice(0, 10),
      totalMessages: 6,
      chatMessages: 1,
      subscriptions: 1,
      cheers: 2,
      giftSubs: 1,
      raids: 1,
      // 只算 CHEER 的 bits（100 + null→0）；SUBSCRIPTION 的 999 不計
      totalBits: 100,
    });
    // B 正確列 id/updatedAt 不被空更新刷新
    expect(byId.get("agg-b-correct")).toMatchObject({
      totalMessages: 2,
      updatedDay: "2026-01-01",
    });
    expect(byId.has("agg-anon-stale")).toBe(false);
    expect(byId.has("agg-a-orphan")).toBe(false);
    expect(byId.has("agg-d-orphan")).toBe(false);
    expect(rows.find((r) => r.viewerId === VIEWER_E1)).toMatchObject({
      totalMessages: 1,
      chatMessages: 1,
    });
    expect(byId.get("agg-e2-boundary")).toMatchObject({ updatedDay: "2026-01-01" });
    expect(byId.get("agg-a-next-day")).toMatchObject({ totalMessages: 3 });
    expect(byId.get("agg-a-old-day")).toMatchObject({ totalMessages: 8 });
    expect(rows.some((r) => r.viewerId === VIEWER_ANON)).toBe(false);

    // 第二次：diff 一致整日跳過，零變更、B 列仍不動
    const second = await rebuildDailyMessageAggs(DAY, DAY);
    expect(second.insertedRows).toBe(0);
    const rowsAfter = await aggRows();
    expect(rowsAfter.find((r) => r.id === "agg-b-correct")?.updatedDay).toBe("2026-01-01");
  });

  it("既有 agg 計數錯誤（含 totalBits NULL）被修正為重算值", async () => {
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", new Date(DAY.getTime() + 60_000));
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHEER", new Date(DAY.getTime() + 120_000), 50);
    await pg.exec(
      `INSERT INTO viewer_channel_message_daily_aggs
         (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", subscriptions,
          cheers, "giftSubs", raids, "totalBits", "updatedAt")
       VALUES ('agg-a-wrong', $1, $2, $3::timestamp, 99, 99, 9, 9, 9, 9, NULL,
               '2026-01-01 00:00:00'::timestamp)`,
      [VIEWER_A, CHANNEL_ID, DAY.toISOString()]
    );

    const result = await rebuildDailyMessageAggs(DAY, DAY);
    expect(result.insertedRows).toBeGreaterThan(0);
    const rows = await aggRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "agg-a-wrong",
      totalMessages: 2,
      chatMessages: 1,
      subscriptions: 0,
      cheers: 1,
      giftSubs: 0,
      raids: 0,
      totalBits: 50,
    });
    expect(rows[0]!.updatedDay).not.toBe("2026-01-01");
  });

  it("全一致日只剩匿名殘列：diff 判 mismatch、只刪殘列、一致列不動，修後 diff 一致", async () => {
    // A 唯一訊息在 dayStart 邊界、agg 已正確；匿名 viewer 訊息與 agg
    // 互相一致——diff 的 NOT isAnonymized 或邊界 >= 寫反時，diff 會
    // 誤判（殘列不刪 / 修後仍 mismatch），修正路徑本身救不回來
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", DAY);
    await insertAgg("agg-a-boundary", VIEWER_A, CHANNEL_ID, DAY, {
      totalMessages: 1,
      chatMessages: 1,
    });
    await insertMessage(VIEWER_ANON, CHANNEL_ID, "CHAT", new Date(DAY.getTime() + 60_000));
    await insertAgg("agg-anon-only", VIEWER_ANON, CHANNEL_ID, DAY, {
      totalMessages: 1,
      chatMessages: 1,
    });

    const diffBefore = parseRawRows(
      "daily-agg-diff",
      mismatchRowSchema,
      await prisma.$queryRaw(buildDailyAggDiffSql(DAY))
    );
    expect(diffBefore[0]!.mismatch).toBe(true);

    const result = await rebuildDailyMessageAggs(DAY, DAY);
    expect(result.insertedRows).toBe(1);

    const rows = await aggRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "agg-a-boundary", updatedDay: "2026-01-01" });

    const diffAfter = parseRawRows(
      "daily-agg-diff",
      mismatchRowSchema,
      await prisma.$queryRaw(buildDailyAggDiffSql(DAY))
    );
    expect(diffAfter[0]!.mismatch).toBe(false);
  });

  // 七欄逐欄單獨錯一欄（OR 改 AND 或刪任一欄的 mutant 靠全錯案抓不到）；
  // totalBits 用 NULL 驗 IS DISTINCT FROM（改 <> 時 NULL 比較不成立、不修正）
  it.each([
    ["totalMessages", { totalMessages: 3 }],
    ["chatMessages", { chatMessages: 2 }],
    ["subscriptions", { subscriptions: 1 }],
    ["cheers", { cheers: 2 }],
    ["giftSubs", { giftSubs: 1 }],
    ["raids", { raids: 1 }],
  ])("只有 %s 一欄錯誤時仍修正", async (_field, wrong) => {
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHAT", new Date(DAY.getTime() + 60_000));
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHEER", new Date(DAY.getTime() + 120_000), 50);
    await insertAgg("agg-a-one-wrong", VIEWER_A, CHANNEL_ID, DAY, {
      totalMessages: 2,
      chatMessages: 1,
      cheers: 1,
      totalBits: 50,
      ...wrong,
    });
    const result = await rebuildDailyMessageAggs(DAY, DAY);
    expect(result.insertedRows).toBe(1);
    const rows = await aggRows();
    expect(rows[0]).toMatchObject({
      totalMessages: 2,
      chatMessages: 1,
      subscriptions: 0,
      cheers: 1,
      giftSubs: 0,
      raids: 0,
      totalBits: 50,
    });
  });

  it("只有 totalBits 為 NULL 時仍修正（IS DISTINCT FROM）", async () => {
    await insertMessage(VIEWER_A, CHANNEL_ID, "CHEER", new Date(DAY.getTime() + 60_000), 50);
    await pg.exec(
      `INSERT INTO viewer_channel_message_daily_aggs
         (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", subscriptions,
          cheers, "giftSubs", raids, "totalBits", "updatedAt")
       VALUES ('agg-a-bits-null', $1, $2, $3::timestamp, 1, 0, 0, 1, 0, 0, NULL,
               '2026-01-01 00:00:00'::timestamp)`,
      [VIEWER_A, CHANNEL_ID, DAY.toISOString()]
    );
    const result = await rebuildDailyMessageAggs(DAY, DAY);
    expect(result.insertedRows).toBe(1);
    const rows = await aggRows();
    expect(rows[0]!.totalBits).toBe(50);
  });
});
