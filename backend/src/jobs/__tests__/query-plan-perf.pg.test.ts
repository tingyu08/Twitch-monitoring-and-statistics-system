/**
 * 熱查詢執行計畫防線（第 6 輪審查 VY / PERF-4，AEJ rescore-2 #11 擴充）。
 *
 * 索引被 migration 誤刪或查詢形狀退化成全表掃描時，單元測試（mock
 * prisma）與計時型 perf 測試都抓不到；這支在 TEST_POSTGRES_URL 有設定
 * 時執行（CI backend job 已有 postgres service，自動進 CI），在獨立
 * schema 重放全部 migrations 後種入資料，EXPLAIN 斷言熱查詢走預期
 * 索引（含 Index Cond 欄位），且該表無 Seq Scan。
 *
 * enable_seqscan=off 的意義要講清：它證明「索引存在且 planner 用得
 * 上」，不證明正式環境在真實資料分布下會選它（成本估計仍可能選
 * seq scan）。所以斷言同時要求特定索引名出現——索引被刪時 planner
 * 可能改走其他索引（例如唯一索引的非首欄掃描）而不出現 Seq Scan，
 * 只斷言「無 Seq Scan」會假綠。最後一支反向驗證真的 DROP 索引，
 * 斷言同一套 expectIndexPlan 會 throw，再把索引建回。
 *
 * 查詢形狀盡量照正式碼（註解標出處），避免手抄 SQL 與正式查詢漂移；
 * 能匯出 SQL builder 的（每日聚合 diff）直接匯出使用。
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
  "Index Cond"?: string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
}

interface PlanFacts {
  indexes: Set<string>;
  seqScans: Set<string>;
  indexConds: string[];
}

function collectPlanFacts(node: PlanNode, facts: PlanFacts): void {
  if (node["Index Name"]) {
    facts.indexes.add(node["Index Name"]);
  }
  if (node["Index Cond"]) {
    facts.indexConds.push(node["Index Cond"]);
  }
  if (node["Node Type"] === "Seq Scan" && node["Relation Name"]) {
    facts.seqScans.add(node["Relation Name"]);
  }
  for (const child of node.Plans ?? []) {
    collectPlanFacts(child, facts);
  }
}

async function explain(sql: string, params: unknown[] = []): Promise<PlanFacts> {
  const rows = await pg.query<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
    `EXPLAIN (FORMAT JSON) ${sql}`,
    params
  );
  const facts: PlanFacts = { indexes: new Set(), seqScans: new Set(), indexConds: [] };
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) {
    throw new Error("EXPLAIN 未回傳計畫");
  }
  collectPlanFacts(plan, facts);
  return facts;
}

/**
 * AEJ：統一斷言形狀——指定表無 Seq Scan、預期索引（擇一集合只用在
 * planner 有多個合理選擇時）真的出現、Index Cond 含預期欄位。
 * 失敗時 throw 並附實際計畫摘要，反向驗證靠這個 throw 證明非假綠。
 */
async function expectIndexPlan(
  sql: string,
  params: unknown[],
  expected: { table: string; indexes: string[]; indexCondIncludes?: string }
): Promise<PlanFacts> {
  const facts = await explain(sql, params);
  const problems: string[] = [];
  if (facts.seqScans.has(expected.table)) {
    problems.push(`${expected.table} 出現 Seq Scan`);
  }
  if (!expected.indexes.some((name) => facts.indexes.has(name))) {
    problems.push(
      `未使用預期索引 ${expected.indexes.join(" / ")}（實際：${[...facts.indexes].join(", ") || "無"}）`
    );
  }
  if (
    expected.indexCondIncludes &&
    !facts.indexConds.some((cond) => cond.includes(expected.indexCondIncludes as string))
  ) {
    problems.push(
      `Index Cond 未含 ${expected.indexCondIncludes}（實際：${facts.indexConds.join(" | ") || "無"}）`
    );
  }
  if (problems.length > 0) {
    throw new Error(`查詢計畫退化：${problems.join("；")}`);
  }
  return facts;
}

describePg("熱查詢執行計畫（VY PERF-4 / AEJ #11, PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    // 種子量級只需讓 planner 有理由用索引；斷言靠 enable_seqscan=off +
    // 索引名 + Index Cond，不靠成本估計的脆弱邊界。布林/狀態欄位刻意
    // 讓目標值占少數（channels 監控掃描除外，見該種子註解），
    // 避免 planner 改走主鍵或其他索引。
    await pg.exec(`
      INSERT INTO viewers (id, "twitchUserId", "displayName", "updatedAt")
      SELECT 'v' || g, 'tw' || g, 'Viewer ' || g, CURRENT_TIMESTAMP
      FROM generate_series(1, 50) AS g;
      INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
      SELECT 's' || g, 'ts' || g, 'Streamer ' || g, CURRENT_TIMESTAMP
      FROM generate_series(1, 10) AS g;
      INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
      SELECT 'c' || g, 'tc' || g, 'channel' || g, CURRENT_TIMESTAMP
      FROM generate_series(1, 20) AS g;
      -- 監控掃描種子：多數監控中，cursor 查詢靠 (isMonitored, id) 有序掃描
      INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "updatedAt")
      SELECT 'cx' || g, 'tcx' || g, 'extra' || g, g <= 1500, CURRENT_TIMESTAMP
      FROM generate_series(1, 2000) AS g;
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
        1, 1,
        TIMESTAMP '2026-11-01 00:00:00' + ((v * 100 + c * 10 + d) || ' minutes')::interval
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c,
           generate_series(0, 29) AS d;
      INSERT INTO viewer_channel_daily_stats
        (id, "viewerId", "channelId", date, "watchSeconds", "updatedAt")
      SELECT
        'ds' || v || '-' || c || '-' || d,
        'v' || v, 'c' || c,
        TIMESTAMP '2026-11-01 00:00:00' + (d || ' days')::interval,
        60,
        TIMESTAMP '2026-11-01 00:00:00' + ((v * 100 + c * 10 + d) || ' minutes')::interval
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c,
           generate_series(0, 29) AS d;
      INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
      SELECT
        'ss' || c || '-' || d, 'c' || c,
        TIMESTAMP '2026-08-01 12:00:00' + (d || ' days')::interval,
        CASE WHEN d = 99 THEN NULL
             ELSE TIMESTAMP '2026-08-01 14:00:00' + (d || ' days')::interval END,
        CURRENT_TIMESTAMP
      FROM generate_series(1, 20) AS c,
           generate_series(0, 99) AS d;
      INSERT INTO twitch_tokens
        (id, "ownerType", "accessToken", status, "expiresAt", "updatedAt")
      SELECT
        'tok' || g,
        CASE WHEN g % 10 = 0 THEN 'streamer' ELSE 'viewer' END,
        'x',
        CASE WHEN g % 10 = 0 THEN 'active' WHEN g % 2 = 0 THEN 'expired' ELSE 'revoked' END,
        TIMESTAMP '2026-11-01 00:00:00' + (g || ' hours')::interval,
        CURRENT_TIMESTAMP
      FROM generate_series(1, 1000) AS g;
      INSERT INTO extension_heartbeat_dedups
        (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds", "createdAt")
      SELECT
        'hb' || v || '-' || c || '-' || h,
        'hbk' || v || '-' || c || '-' || h,
        'v' || v, 'c' || c,
        TIMESTAMP '2026-11-01 00:00:00' + (h || ' hours')::interval,
        60,
        TIMESTAMP '2026-10-01 00:00:00' + (h || ' hours')::interval
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c,
           generate_series(0, 9) AS h;
      INSERT INTO user_follows (id, "userId", "userType", "channelId")
      SELECT
        'uf' || v || '-' || c, 'v' || v,
        CASE WHEN v <= 2 THEN 'viewer' ELSE 'streamer' END,
        'c' || c
      FROM generate_series(1, 50) AS v,
           generate_series(1, 20) AS c;
      INSERT INTO refresh_token_families (id, "viewerId", "expiresAt")
      SELECT
        'rtf' || v || '-' || g, 'v' || v,
        TIMESTAMP '2026-11-01 00:00:00' + (g || ' days')::interval
      FROM generate_series(1, 50) AS v,
           generate_series(0, 19) AS g;
      INSERT INTO cheer_events (id, "streamerId", bits, "cheeredAt", "cheeredDate")
      SELECT
        'ce' || s || '-' || d, 's' || s, 100,
        TIMESTAMP '2026-08-01 12:00:00' + (d || ' days')::interval,
        TIMESTAMP '2026-08-01 00:00:00' + (d || ' days')::interval
      FROM generate_series(1, 10) AS s,
           generate_series(0, 199) AS d;
      ANALYZE viewer_channel_messages;
      ANALYZE viewer_channel_message_daily_aggs;
      ANALYZE viewer_channel_daily_stats;
      ANALYZE channels;
      ANALYZE stream_sessions;
      ANALYZE twitch_tokens;
      ANALYZE extension_heartbeat_dedups;
      ANALYZE user_follows;
      ANALYZE refresh_token_families;
      ANALYZE cheer_events;
      SET enable_seqscan = off;
    `);
    // VACUUM 不能跑在多語句的隱含交易內，逐表單句執行；
    // visibility map 設定後 index-only 成本估計才可信。
    for (const table of [
      "viewer_channel_messages",
      "viewer_channel_message_daily_aggs",
      "viewer_channel_daily_stats",
      "channels",
      "stream_sessions",
      "twitch_tokens",
      "extension_heartbeat_dedups",
      "user_follows",
      "refresh_token_families",
      "cheer_events",
    ]) {
      await pg.exec(`VACUUM ANALYZE ${table}`);
    }
  }, 120_000);

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("每日聚合 diff 走 timestamp/date 索引，不全表掃描", async () => {
    const sql = buildDailyAggDiffSql(new Date("2026-11-15T00:00:00.000Z"));
    const facts = await explain(sql.text, sql.values as unknown[]);

    expect(facts.seqScans.has("viewer_channel_messages")).toBe(false);
    expect(facts.seqScans.has("viewer_channel_message_daily_aggs")).toBe(false);
    const usesMessageIndex =
      facts.indexes.has("viewer_channel_messages_timestamp_idx") ||
      facts.indexes.has("viewer_channel_messages_viewerId_channelId_timestamp_idx") ||
      facts.indexes.has("viewer_channel_messages_channelId_timestamp_idx");
    expect(usesMessageIndex).toBe(true);
    const usesAggIndex =
      facts.indexes.has("viewer_channel_message_daily_aggs_date_idx") ||
      facts.indexes.has("viewer_channel_message_daily_aggs_viewerId_channelId_date_key");
    expect(usesAggIndex).toBe(true);
  });

  it("訊息統計範圍查詢走 (viewerId, channelId, date) 唯一索引", async () => {
    // getViewerMessageStats 的 agg 範圍查詢形狀
    await expectIndexPlan(
      `SELECT date, "totalMessages" FROM viewer_channel_message_daily_aggs
       WHERE "viewerId" = $1 AND "channelId" = $2
         AND date >= $3::timestamp AND date < $4::timestamp
       ORDER BY date ASC`,
      ["v1", "c1", "2026-11-01 00:00:00", "2026-12-01 00:00:00"],
      {
        table: "viewer_channel_message_daily_aggs",
        indexes: ["viewer_channel_message_daily_aggs_viewerId_channelId_date_key"],
        indexCondIncludes: '"viewerId"',
      }
    );
  });

  it("原始訊息依 viewer/channel/時間查詢走複合索引", async () => {
    await expectIndexPlan(
      `SELECT COUNT(*) FROM viewer_channel_messages
       WHERE "viewerId" = $1 AND "channelId" = $2
         AND timestamp >= $3::timestamp AND timestamp < $4::timestamp`,
      ["v1", "c1", "2026-11-01 00:00:00", "2026-12-01 00:00:00"],
      {
        table: "viewer_channel_messages",
        indexes: ["viewer_channel_messages_viewerId_channelId_timestamp_idx"],
        indexCondIncludes: '"viewerId"',
      }
    );
  });

  it("監控頻道 cursor 掃描走 (isMonitored, id) 索引", async () => {
    // update-live-status.repository fetchMonitoredChannelBatch 形狀
    await expectIndexPlan(
      `SELECT id, "twitchChannelId", "channelName", "isLive", "lastLiveCheckAt",
              "currentViewerCount", "currentTitle", "currentGameName", "currentStreamStartedAt"
       FROM channels
       WHERE "twitchChannelId" <> '' AND "isMonitored" = true AND id > $1
       ORDER BY id ASC LIMIT 100`,
      ["cx1400"],
      {
        table: "channels",
        indexes: ["channels_isMonitored_id_idx"],
        indexCondIncludes: '"isMonitored"',
      }
    );
  });

  it("streamer 統計 session 範圍走 (channelId, startedAt) 索引", async () => {
    // streamer-stats.service sessions 查詢形狀
    await expectIndexPlan(
      `SELECT id, "startedAt", "endedAt" FROM stream_sessions
       WHERE "channelId" = $1 AND "startedAt" >= $2::timestamp AND "endedAt" IS NOT NULL
       ORDER BY "startedAt" ASC`,
      ["c1", "2026-11-01 00:00:00"],
      {
        table: "stream_sessions",
        indexes: ["stream_sessions_channelId_startedAt_idx"],
        indexCondIncludes: '"channelId"',
      }
    );
  });

  it("每日統計重疊 session 範圍走 endedAt 索引", async () => {
    // channel-stats-sync.job updateDailyStatsForDay 形狀（無 channelId）
    await expectIndexPlan(
      `SELECT "channelId", "startedAt", "endedAt" FROM stream_sessions
       WHERE "startedAt" < $1::timestamp AND "endedAt" > $2::timestamp`,
      ["2026-11-16 00:00:00", "2026-11-15 00:00:00"],
      {
        table: "stream_sessions",
        indexes: ["stream_sessions_endedAt_idx"],
        indexCondIncludes: '"endedAt"',
      }
    );
  });

  it("直播中 session 查詢走 (channelId, endedAt) 索引", async () => {
    await expectIndexPlan(
      `SELECT id FROM stream_sessions WHERE "channelId" = $1 AND "endedAt" IS NULL`,
      ["c1"],
      {
        table: "stream_sessions",
        indexes: ["stream_sessions_channelId_endedAt_idx"],
        indexCondIncludes: '"channelId"',
      }
    );
  });

  it("token 挑選走 (ownerType, status) 索引", async () => {
    // twitch-token-picker 形狀（streamerId 未指定時的 owner/status 篩選）
    await expectIndexPlan(
      `SELECT id FROM twitch_tokens
       WHERE "refreshToken" IS NOT NULL AND "ownerType" = $1 AND status = $2
       ORDER BY "updatedAt" DESC LIMIT 1`,
      ["streamer", "active"],
      {
        table: "twitch_tokens",
        indexes: ["twitch_tokens_ownerType_status_idx"],
        indexCondIncludes: '"ownerType"',
      }
    );
  });

  it("heartbeat dedup 區間查詢走 (viewerId, channelId, heartbeatTimestamp) 索引", async () => {
    // heartbeat-ingest.repository fetchExistingDedupIntervals 形狀
    // （多組 pair IN）；索引名因 63 字元上限被截斷。
    await expectIndexPlan(
      `SELECT "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds"
       FROM extension_heartbeat_dedups
       WHERE ("viewerId", "channelId") IN (($1::text, $2::text), ($3::text, $4::text))
         AND "heartbeatTimestamp" > $5::timestamp
         AND "heartbeatTimestamp" < $6::timestamp`,
      ["v1", "c1", "v2", "c2", "2026-11-01 00:00:00", "2026-11-02 00:00:00"],
      {
        table: "extension_heartbeat_dedups",
        indexes: ["extension_heartbeat_dedups_viewerId_channelId_heartbeatTime_idx"],
        indexCondIncludes: '"viewerId"',
      }
    );
  });

  it("heartbeat dedup 清理走 createdAt 索引", async () => {
    // cleanup-extension-heartbeat-dedup.job 形狀
    await expectIndexPlan(
      `SELECT id FROM extension_heartbeat_dedups WHERE "createdAt" < $1::timestamp`,
      ["2026-10-02 00:00:00"],
      {
        table: "extension_heartbeat_dedups",
        indexes: ["extension_heartbeat_dedups_createdAt_idx"],
        indexCondIncludes: '"createdAt"',
      }
    );
  });

  it("追蹤清單分流走 (userId, userType) 索引", async () => {
    await expectIndexPlan(
      `SELECT "userId", "userType" FROM user_follows
       WHERE "userId" = $1 AND "userType" = $2`,
      ["v2", "viewer"],
      {
        table: "user_follows",
        indexes: ["user_follows_userId_userType_idx"],
        indexCondIncludes: '"userId"',
      }
    );
  });

  it("每日觀看統計範圍走 (viewerId, channelId, date) 唯一索引", async () => {
    await expectIndexPlan(
      `SELECT date, "watchSeconds" FROM viewer_channel_daily_stats
       WHERE "viewerId" = $1 AND "channelId" = $2
         AND date >= $3::timestamp AND date < $4::timestamp
       ORDER BY date ASC`,
      ["v1", "c1", "2026-11-01 00:00:00", "2026-12-01 00:00:00"],
      {
        table: "viewer_channel_daily_stats",
        indexes: ["viewer_channel_daily_stats_viewerId_channelId_date_key"],
        indexCondIncludes: '"viewerId"',
      }
    );
  });

  it("refresh token family 過期清理走 expiresAt 索引", async () => {
    await expectIndexPlan(
      `SELECT id FROM refresh_token_families WHERE "expiresAt" < $1::timestamptz`,
      ["2026-11-03 00:00:00+00"],
      {
        table: "refresh_token_families",
        indexes: ["refresh_token_families_expiresAt_idx"],
        indexCondIncludes: '"expiresAt"',
      }
    );
  });

  it("bits 每日聚合走 (streamerId, cheeredDate) 索引", async () => {
    // revenue-bits-agg.service refreshBitsDailyAgg 形狀
    await expectIndexPlan(
      `SELECT to_char("cheeredDate", 'YYYY-MM-DD') AS date, SUM(bits)
       FROM cheer_events
       WHERE "streamerId" = $1 AND "cheeredDate" >= $2::timestamp
       GROUP BY to_char("cheeredDate", 'YYYY-MM-DD')`,
      ["s1", "2027-01-01 00:00:00"],
      {
        table: "cheer_events",
        indexes: ["cheer_events_streamerId_cheeredDate_idx"],
        indexCondIncludes: '"streamerId"',
      }
    );
  });

  // AEJ 反向驗證（真）：先證明 date-only 查詢走 date_idx，再 DROP 它，
  // 同一套 expectIndexPlan 必須 throw（planner 改走唯一索引非首欄掃描
  // 也算退化，因為 date_idx 消失了）。最後把索引建回，不影響其他案例。
  it("DROP 索引後同一斷言真的失敗（反向驗證）", async () => {
    const sql = `SELECT id FROM viewer_channel_message_daily_aggs WHERE date = $1::timestamp`;
    const params = ["2026-11-15 00:00:00"];
    const expected = {
      table: "viewer_channel_message_daily_aggs",
      indexes: ["viewer_channel_message_daily_aggs_date_idx"],
      indexCondIncludes: "date",
    };

    await expectIndexPlan(sql, params, expected);

    await pg.exec(`DROP INDEX "viewer_channel_message_daily_aggs_date_idx"`);
    try {
      await expect(expectIndexPlan(sql, params, expected)).rejects.toThrow(/查詢計畫退化/);
    } finally {
      await pg.exec(
        `CREATE INDEX "viewer_channel_message_daily_aggs_date_idx"
         ON viewer_channel_message_daily_aggs (date)`
      );
    }
  });
});
