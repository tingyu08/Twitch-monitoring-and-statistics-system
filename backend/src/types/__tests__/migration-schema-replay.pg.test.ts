/**
 * migration 在非 public schema 重放的防回歸測試。
 *
 * 曾有 migration guard 寫死 table_schema = 'public'（隔離 schema
 * 重放時靜默跳過、messageText 沒 DEFAULT，flush 整批失敗），也有
 * FK guard 只比 pg_constraint.conname（同名約束在其他 schema
 * 存在時靜默跳過本 schema 的 FK）。本支在第一個 schema 還存在時
 * 重放第二個，斷言第二個 schema 的 DEFAULT 與 FK 齊全；只跑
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

  it("第二個 schema 的 messageText 有 DEFAULT ''", async () => {
    const rows = await second.query<{ column_default: string | null }>(
      `SELECT column_default FROM information_schema.columns
        WHERE table_schema = $1
          AND table_name = 'viewer_channel_messages'
          AND column_name = 'messageText'`,
      [second.schema]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.column_default).toContain("''");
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
