/**
 * 保留清理 raw SQL 的真 PostgreSQL 整合測試。
 *
 * 三條不可逆路徑（cheer 身分匿名化、稽核 IP 清除、零參照孤兒頻道
 * DELETE）以前只有 mock 測試看 SQL 字串，欄位名打錯、NOT EXISTS
 * 參照表不存在這類錯誤 mock 抓不到。這支在 TEST_POSTGRES_URL 有設定
 * 時才執行（CI 已設 postgres:17 service），在獨立 schema 重放
 * migrations 建表，走真碼路徑（含真寫入守衛，只做串行與批量間隔）。
 * 本機可用 PGlite socket server 驗證（--runInBand，最終以 CI 為準）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("retention_pg");
});

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import {
  cleanupCheerIdentityRetention,
  cleanupPrivacyAuditIpRetention,
  purgeOrphanChannels,
} from "../retention-cleanup.service";

const pg = createPgTestDb("retention_pg");

const NOW = new Date("2026-06-01T00:00:00.000Z");
const OLD = "2025-01-01 00:00:00";
const RECENT = "2026-05-01 00:00:00";

describePg("retention cleanup raw SQL（真 PostgreSQL）", () => {
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    await pg.init();
    process.env.CHEER_IDENTITY_RETENTION_DAYS = "365";
    process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS = "90";
    process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "true";

    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('ret-streamer', 'ret-streamer-tw', 'Ret', CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt")
       VALUES ('ret-viewer', 'ret-viewer-tw', CURRENT_TIMESTAMP)`
    );
    // cheer：過期有身分、過期只有 userName、過期已匿名、未過期有身分
    await pg.exec(
      `INSERT INTO cheer_events
         (id, "streamerId", "twitchUserId", "userName", bits, "isAnonymous", "cheeredAt")
       VALUES
         ('cheer-old', 'ret-streamer', 'fan-1', 'FanOne', 500, false, $1::timestamp),
         ('cheer-old-name', 'ret-streamer', NULL, 'FanTwo', 100, false, $1::timestamp),
         ('cheer-old-anon', 'ret-streamer', NULL, NULL, 50, true, $1::timestamp),
         ('cheer-recent', 'ret-streamer', 'fan-3', 'FanThree', 200, false, $2::timestamp),
         ('cheer-old-id', 'ret-streamer', 'fan-4', NULL, 10, false, $1::timestamp),
         ('cheer-cutoff', 'ret-streamer', 'fan-5', 'FanFive', 10, false,
          '2025-06-01 00:00:00'::timestamp)`,
      [OLD, RECENT]
    );
    // 稽核：過期有 IP、過期已清、未過期有 IP
    await pg.exec(
      `INSERT INTO privacy_audit_logs
         (id, "viewerId", action, details, "ipAddress", "userAgent", "timestamp")
       VALUES
         ('audit-old', 'ret-viewer', 'consent_updated', '{}', '203.0.113.1', 'UA', $1::timestamp),
         ('audit-old-clean', 'ret-viewer', 'consent_updated', '{}', NULL, NULL, $1::timestamp),
         ('audit-recent', 'ret-viewer', 'consent_updated', '{}', '203.0.113.2', 'UA', $2::timestamp),
         ('audit-old-ip', 'ret-viewer', 'consent_updated', '{}', '203.0.113.3', NULL, $1::timestamp),
         ('audit-old-ua', 'ret-viewer', 'consent_updated', '{}', NULL, 'UA', $1::timestamp),
         ('audit-cutoff', 'ret-viewer', 'consent_updated', '{}', '203.0.113.4', 'UA',
          '2026-03-03 00:00:00'::timestamp)`,
      [OLD, RECENT]
    );
    // 頻道：零參照孤兒（應刪）、有追蹤參照、有場次參照、platform、
    // 監控中、仍綁 streamer（後五者不刪）
    await pg.exec(
      `INSERT INTO channels
         (id, "streamerId", "twitchChannelId", "channelName", "isMonitored", source, "updatedAt")
       VALUES
         ('ch-orphan', NULL, 'tw-orphan', 'orphan', false, 'external', CURRENT_TIMESTAMP),
         ('ch-followed', NULL, 'tw-followed', 'followed', false, 'external', CURRENT_TIMESTAMP),
         ('ch-session', NULL, 'tw-session', 'session', false, 'external', CURRENT_TIMESTAMP),
         ('ch-platform', NULL, 'tw-platform', 'platform', false, 'platform', CURRENT_TIMESTAMP),
         ('ch-monitored', NULL, 'tw-monitored', 'monitored', true, 'external', CURRENT_TIMESTAMP),
         ('ch-owned', 'ret-streamer', 'tw-owned', 'owned', false, 'external', CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       VALUES ('follow-1', 'ret-viewer', 'viewer', 'ch-followed')`
    );
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
       VALUES ('sess-1', 'ch-session', $1::timestamp, $1::timestamp, CURRENT_TIMESTAMP)`,
      [OLD]
    );
  });

  afterAll(async () => {
    process.env = savedEnv;
    await pg.teardown(prisma);
  });

  it("cheer 過期身分匿名化：bits 與未過期列不動，重跑收斂為 0", async () => {
    expect(await cleanupCheerIdentityRetention(NOW)).toBe(3);

    const rows = await pg.query<{
      id: string;
      twitchUserId: string | null;
      userName: string | null;
      bits: number;
      isAnonymous: boolean;
    }>(`SELECT id, "twitchUserId", "userName", bits, "isAnonymous" FROM cheer_events ORDER BY id`);
    expect(rows).toEqual([
      {
        id: "cheer-cutoff",
        twitchUserId: "fan-5",
        userName: "FanFive",
        bits: 10,
        isAnonymous: false,
      },
      { id: "cheer-old", twitchUserId: null, userName: null, bits: 500, isAnonymous: true },
      { id: "cheer-old-anon", twitchUserId: null, userName: null, bits: 50, isAnonymous: true },
      { id: "cheer-old-id", twitchUserId: null, userName: null, bits: 10, isAnonymous: true },
      { id: "cheer-old-name", twitchUserId: null, userName: null, bits: 100, isAnonymous: true },
      {
        id: "cheer-recent",
        twitchUserId: "fan-3",
        userName: "FanThree",
        bits: 200,
        isAnonymous: false,
      },
    ]);
    expect(await cleanupCheerIdentityRetention(NOW)).toBe(0);
  });

  it("稽核過期 IP/UA 清除：action 與未過期列保留，重跑收斂為 0", async () => {
    expect(await cleanupPrivacyAuditIpRetention(NOW)).toBe(3);

    const rows = await pg.query<{
      id: string;
      action: string;
      ipAddress: string | null;
      userAgent: string | null;
    }>(`SELECT id, action, "ipAddress", "userAgent" FROM privacy_audit_logs ORDER BY id`);
    expect(rows).toEqual([
      {
        id: "audit-cutoff",
        action: "consent_updated",
        ipAddress: "203.0.113.4",
        userAgent: "UA",
      },
      { id: "audit-old", action: "consent_updated", ipAddress: null, userAgent: null },
      { id: "audit-old-clean", action: "consent_updated", ipAddress: null, userAgent: null },
      { id: "audit-old-ip", action: "consent_updated", ipAddress: null, userAgent: null },
      { id: "audit-old-ua", action: "consent_updated", ipAddress: null, userAgent: null },
      {
        id: "audit-recent",
        action: "consent_updated",
        ipAddress: "203.0.113.2",
        userAgent: "UA",
      },
    ]);
    expect(await cleanupPrivacyAuditIpRetention(NOW)).toBe(0);
  });

  it("孤兒頻道只刪零參照者：有參照/platform/監控中/有主都不動", async () => {
    expect(await purgeOrphanChannels()).toBe(1);

    const rows = await pg.query<{ id: string }>(`SELECT id FROM channels ORDER BY id`);
    expect(rows.map((row) => row.id)).toEqual([
      "ch-followed",
      "ch-monitored",
      "ch-owned",
      "ch-platform",
      "ch-session",
    ]);
    // 參照列本身不被 cascade 刪掉
    const follows = await pg.query<{ id: string }>(`SELECT id FROM user_follows`);
    expect(follows).toHaveLength(1);
    expect(await purgeOrphanChannels()).toBe(0);
  });

  it("指向 channels 的外鍵表清單與孤兒清除的參照檢查一致（新增關聯要同步）", async () => {
    const rows = await pg.query<{ table_name: string }>(
      `SELECT DISTINCT tc.table_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON tc.constraint_name = ccu.constraint_name
          AND tc.table_schema = ccu.table_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND ccu.table_name = 'channels'
          AND tc.table_schema = current_schema()
        ORDER BY tc.table_name`
    );
    // 清單須與 purgeOrphanChannels 實際 SQL 的 NOT EXISTS 表逐一對齊，
    // 只比對 schema 與寫死清單，漏寫一條 NOT EXISTS 仍會假綠。
    const serviceSource = readFileSync(join(__dirname, "../retention-cleanup.service.ts"), "utf8");
    const checkedTables = [
      ...serviceSource.matchAll(
        /NOT EXISTS \(\s*SELECT 1 FROM (\w+) WHERE "channelId" = ch\.id\s*\)/g
      ),
    ]
      .map((match) => match[1])
      .sort();
    expect(checkedTables).toEqual(rows.map((row) => row.table_name));
    expect(rows.map((row) => row.table_name)).toEqual([
      "channel_hourly_stats",
      "extension_heartbeat_dedups",
      "stream_sessions",
      "user_follows",
      "viewer_channel_clips",
      "viewer_channel_daily_stats",
      "viewer_channel_lifetime_stats",
      "viewer_channel_message_daily_aggs",
      "viewer_channel_messages",
      "viewer_channel_summary",
      "viewer_channel_videos",
      "viewer_dashboard_layouts",
      "watch_time_recalc_queue",
    ]);
  });

  it("cheer 分批：3001 筆過期列全數處理（3000+1 兩批）", async () => {
    await pg.exec(
      `INSERT INTO cheer_events
         (id, "streamerId", "twitchUserId", "userName", bits, "isAnonymous", "cheeredAt")
       SELECT 'cheer-batch-' || g, 'ret-streamer', 'fan-batch', 'Batch', 1, false,
              $1::timestamp
         FROM generate_series(1, 3001) AS g`,
      [OLD]
    );
    expect(await cleanupCheerIdentityRetention(NOW)).toBe(3001);
    expect(await cleanupCheerIdentityRetention(NOW)).toBe(0);
  });

  it("孤兒排在 3000 筆被參照候選之後仍被刪（參照過濾在 LIMIT 之前）", async () => {
    await pg.exec(
      `INSERT INTO channels
         (id, "streamerId", "twitchChannelId", "channelName", "isMonitored", source, "updatedAt")
       SELECT 'ch-ref-' || g, NULL, 'tw-ref-' || g, 'ref', false, 'external',
              CURRENT_TIMESTAMP
         FROM generate_series(1, 3000) AS g`
    );
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       SELECT 'follow-ref-' || g, 'ret-viewer', 'viewer', 'ch-ref-' || g
         FROM generate_series(1, 3000) AS g`
    );
    await pg.exec(
      `INSERT INTO channels
         (id, "streamerId", "twitchChannelId", "channelName", "isMonitored", source, "updatedAt")
       VALUES ('ch-orphan-late', NULL, 'tw-orphan-late', 'late', false, 'external',
               CURRENT_TIMESTAMP)`
    );
    expect(await purgeOrphanChannels()).toBe(1);
    const rows = await pg.query<{ id: string }>(
      `SELECT id FROM channels WHERE id = 'ch-orphan-late'`
    );
    expect(rows).toHaveLength(0);
    const referenced = await pg.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM channels WHERE id LIKE 'ch-ref-%'`
    );
    expect(referenced[0]?.count).toBe("3000");
  });
});
