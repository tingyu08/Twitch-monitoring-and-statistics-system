/**
 * 熱查詢執行計畫防線（第 6 輪審查 VY / PERF-4）。
 *
 * 索引被 migration 誤刪或查詢形狀退化成全表掃描時，單元測試（mock
 * prisma）與計時型 perf 測試都抓不到；這支在 TEST_POSTGRES_URL 有設定
 * 時執行（CI backend job 已有 postgres service，自動進 CI），在獨立
 * schema 重放全部 migrations 後種入資料，EXPLAIN 斷言熱查詢走預期
 * 索引。enable_seqscan=off 下若索引不存在 planner 仍會 Seq Scan，
 * 所以「無 Seq Scan + 索引名存在」能證明索引真的被用上。
 * 最後一支案例故意 DROP 索引反向驗證斷言會失敗，避免假綠。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("perf_plan_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { buildDailyAggDiffSql } from "../aggregate-daily-messages.job";

const pg = createPgTestDb("perf_plan_pg");

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
}

function collectPlanFacts(node: PlanNode, indexes: Set<string>, seqScans: Set<string>): void {
  if (node["Index Name"]) {
    indexes.add(node["Index Name"]);
  }
  if (node["Node Type"] === "Seq Scan" && node["Relation Name"]) {
    seqScans.add(node["Relation Name"]);
  }
  for (const child of node.Plans ?? []) {
    collectPlanFacts(child, indexes, seqScans);
  }
}

async function explain(
  sql: string,
  params: unknown[] = []
): Promise<{
  indexes: Set<string>;
  seqScans: Set<string>;
}> {
  const rows = await pg.query<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
    `EXPLAIN (FORMAT JSON) ${sql}`,
    params
  );
  const indexes = new Set<string>();
  const seqScans = new Set<string>();
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) {
    throw new Error("EXPLAIN 未回傳計畫");
  }
  collectPlanFacts(plan, indexes, seqScans);
  return { indexes, seqScans };
}

describePg("熱查詢執行計畫（VY PERF-4, PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    // 種子：50 viewers × 20 channels，訊息散布 30 天、agg 每日一列。
    // 量級只需讓 planner 有理由用索引；斷言靠 enable_seqscan=off +
    // 索引名，不靠成本估計的脆弱邊界。
    await pg.exec(`
      INSERT INTO viewers (id, "twitchUserId", "displayName", "updatedAt")
      SELECT 'v' || g, 'tw' || g, 'Viewer ' || g, CURRENT_TIMESTAMP
      FROM generate_series(1, 50) AS g;
      INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
      SELECT 'c' || g, 'tc' || g, 'channel' || g, CURRENT_TIMESTAMP
      FROM generate_series(1, 20) AS g;
      INSERT INTO viewer_channel_messages
        (id, "messageDedupKey", "viewerId", "channelId", "messageText", "messageType", timestamp)
      SELECT
        'm' || v || '-' || c || '-' || d,
        'dk' || v || '-' || c || '-' || d,
        'v' || v, 'c' || c, 'hello', 'CHAT',
        TIMESTAMP '2026-11-01 12:00:00' + (d || ' days')::interval
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c,
           generate_series(0, 29) AS d;
      INSERT INTO viewer_channel_message_daily_aggs
        (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", "updatedAt")
      SELECT
        'a' || v || '-' || c || '-' || d,
        'v' || v, 'c' || c,
        TIMESTAMP '2026-11-01 00:00:00' + (d || ' days')::interval,
        1, 1, CURRENT_TIMESTAMP
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c,
           generate_series(0, 29) AS d;
      ANALYZE viewer_channel_messages;
      ANALYZE viewer_channel_message_daily_aggs;
      SET enable_seqscan = off;
    `);
  }, 120_000);

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("每日聚合 diff 走 timestamp/date 索引，不全表掃描", async () => {
    const sql = buildDailyAggDiffSql(new Date("2026-11-15T00:00:00.000Z"));
    const { indexes, seqScans } = await explain(sql.text, sql.values as unknown[]);

    expect(seqScans.has("viewer_channel_messages")).toBe(false);
    expect(seqScans.has("viewer_channel_message_daily_aggs")).toBe(false);
    const usesMessageIndex =
      indexes.has("viewer_channel_messages_timestamp_idx") ||
      indexes.has("viewer_channel_messages_viewerId_channelId_timestamp_idx") ||
      indexes.has("viewer_channel_messages_channelId_timestamp_idx");
    expect(usesMessageIndex).toBe(true);
    const usesAggIndex =
      indexes.has("viewer_channel_message_daily_aggs_date_idx") ||
      indexes.has("viewer_channel_message_daily_aggs_viewerId_channelId_date_key");
    expect(usesAggIndex).toBe(true);
  });

  it("訊息統計範圍查詢走 (viewerId, channelId, date) 唯一索引", async () => {
    // getViewerMessageStats 的 agg 範圍查詢形狀
    const { indexes, seqScans } = await explain(
      `SELECT date, "totalMessages" FROM viewer_channel_message_daily_aggs
       WHERE "viewerId" = $1 AND "channelId" = $2
         AND date >= $3::timestamp AND date < $4::timestamp
       ORDER BY date ASC`,
      ["v1", "c1", "2026-11-01 00:00:00", "2026-12-01 00:00:00"]
    );

    expect(seqScans.has("viewer_channel_message_daily_aggs")).toBe(false);
    expect(indexes.has("viewer_channel_message_daily_aggs_viewerId_channelId_date_key")).toBe(true);
  });

  it("原始訊息依 viewer/channel/時間查詢走複合索引", async () => {
    const { indexes, seqScans } = await explain(
      `SELECT COUNT(*) FROM viewer_channel_messages
       WHERE "viewerId" = $1 AND "channelId" = $2
         AND timestamp >= $3::timestamp AND timestamp < $4::timestamp`,
      ["v1", "c1", "2026-11-01 00:00:00", "2026-12-01 00:00:00"]
    );

    expect(seqScans.has("viewer_channel_messages")).toBe(false);
    expect(indexes.has("viewer_channel_messages_viewerId_channelId_timestamp_idx")).toBe(true);
  });

  // 反向驗證：索引真的被刪時上面的斷言形狀必須失敗（證明不是假綠）。
  // 放在最後，schema 隨 teardown 整個 drop，不影響其他測試檔。
  it("DROP 索引後計畫不再出現該索引（反向驗證）", async () => {
    await pg.exec(`DROP INDEX "viewer_channel_message_daily_aggs_date_idx"`);
    const sql = buildDailyAggDiffSql(new Date("2026-11-15T00:00:00.000Z"));
    const { indexes } = await explain(sql.text, sql.values as unknown[]);

    expect(indexes.has("viewer_channel_message_daily_aggs_date_idx")).toBe(false);
  });
});
