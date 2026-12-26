/**
 * migration 在非 public schema 重放的防回歸測試。
 *
 * 曾有 migration guard 寫死 table_schema = 'public'（隔離 schema
 * 重放時靜默跳過、messageText 沒 DEFAULT，flush 整批失敗），也有
 * FK guard 只比 pg_constraint.conname（同名約束在其他 schema
 * 存在時靜默跳過本 schema 的 FK）。本支在第一個 schema 還存在時
 * 重放第二個，斷言第二個 schema 的 FK 齊全，且死欄位 phase 2
 * 真的在第二個 schema 執行（死欄/死表不存在、日欄位為 date，
 * 守住 phase 2 的 current_schema() guard 不靜默跳過）；只跑
 * 單一 schema 抓不到 conname 跨 schema 誤判。
 */

import type { PrismaClient } from "@prisma/client";

import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";

const first = createPgTestDb("replay_first_pg");
const second = createPgTestDb("replay_second_pg");

// 本支不走 Prisma client，teardown 只需要 $disconnect 形狀
const noPrisma = { $disconnect: async (): Promise<void> => undefined } as unknown as PrismaClient;

describePg("migration 非 public schema 重放（PostgreSQL）", () => {
  beforeAll(async () => {
    await first.init();
    // 第一個 schema 不先刪：conname guard 的跨 schema 誤判
    // 只有在同名約束已存在於其他 schema 時才會發生
    await second.init();
  });

  afterAll(async () => {
    await second.teardown(noPrisma);
    await first.teardown(noPrisma);
  });

  it("第二個 schema 的死欄/死表已刪、日欄位為 date（phase 2 有執行）", async () => {
    const deadColumns = await second.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = $1
          AND (table_name, column_name) IN (
            ('streamers', 'email'),
            ('stream_metrics', 'chatCount'),
            ('viewer_channel_messages', 'messageText'),
            ('viewer_channel_messages', 'badges'),
            ('viewer_channel_messages', 'emotesUsed'),
            ('cheer_events', 'message')
          )`,
      [second.schema]
    );
    expect(deadColumns).toEqual([]);

    const deadTable = await second.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'channel_daily_stats'`,
      [second.schema]
    );
    expect(deadTable).toEqual([]);

    const dateColumns = await second.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns
        WHERE table_schema = $1
          AND (table_name, column_name) IN (
            ('viewer_channel_daily_stats', 'date'),
            ('viewer_channel_message_daily_aggs', 'date'),
            ('subscription_snapshots', 'snapshotDate'),
            ('cheer_events', 'cheeredDate'),
            ('cheer_daily_agg', 'date')
          )
        ORDER BY table_name`,
      [second.schema]
    );
    expect(dateColumns).toHaveLength(5);
    expect(dateColumns.every((row) => row.data_type === "date")).toBe(true);
  });

  it("第二個 schema 的 refresh family 與 recalc queue FK 齊全", async () => {
    const rows = await second.query<{ conname: string }>(
      `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND c.contype = 'f'
          AND c.conname IN (
            'refresh_token_families_viewerId_fkey',
            'watch_time_recalc_queue_viewerId_fkey',
            'watch_time_recalc_queue_channelId_fkey'
          )`,
      [second.schema]
    );
    expect(rows.map((row) => row.conname).sort()).toEqual([
      "refresh_token_families_viewerId_fkey",
      "watch_time_recalc_queue_channelId_fkey",
      "watch_time_recalc_queue_viewerId_fkey",
    ]);
  });
});
