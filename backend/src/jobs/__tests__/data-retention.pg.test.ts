/**
 * 90 天訊息保留刪除的真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，batchDeleteViewerMessages 的 raw DELETE
 * 條件（timestamp < cutoff）寫反或邊界差一天都驗不到。這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，走 DataRetentionJob 真碼路徑：
 * 私有批次刪除以固定 cutoff 驗嚴格小於的邊界，execute() 驗 90 天
 * 截止點的計算方向，以及同輪另外兩條 raw DELETE（watch-time recalc
 * queue 過期清理、refresh family 過期清理）的方向。帳號刪除與匯出
 * 清理兩個步驟 mock 掉（非本批目標）；execute() 的步驟失敗會被
 * runStep 吞掉，所以同時斷言 job-status 記錄為全步驟成功，步驟在
 * 真 PG 壞掉不會假綠。分批以 write guard passthrough spy 記錄每批
 * 刪除筆數證明（最終總數證明不了分批）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("retention_msg_pg")
);

jest.mock("../../services/account-deletion.service", () => ({
  accountDeletionService: {
    executeExpiredDeletions: jest.fn(async () => ({ processed: 0, success: 0, failed: 0 })),
  },
}));

jest.mock("../../services/data-export.service", () => ({
  dataExportService: {
    cleanupExpiredExports: jest.fn(async () => ({ cleaned: 0, failed: 0 })),
    sweepStaleExportTempDirs: jest.fn(async () => undefined),
  },
}));

// 真 write guard + spy 記錄每批刪除筆數（證明分批，見檔頭）
const mockGuardReturns: Array<[string, unknown]> = [];
jest.mock("../../utils/job-write-guard", () => {
  const actual = jest.requireActual("../../utils/job-write-guard");
  return {
    runWithWriteGuard: jest.fn(
      async (key: string, op: () => Promise<unknown>, options?: unknown) => {
        const result = await actual.runWithWriteGuard(key, op, options);
        mockGuardReturns.push([key, result]);
        return result;
      }
    ),
  };
});

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { DataRetentionJob } from "../data-retention.job";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const pg = createPgTestDb("retention_msg_pg");

const VIEWER_ID = "viewer-retention-pg";
const OTHER_VIEWER_ID = "viewer-retention-other-pg";
const CHANNEL_ID = "channel-retention-pg";
const OTHER_CHANNEL_ID = "channel-retention-other-pg";
const DAY_MS = 24 * 60 * 60 * 1000;

interface BatchDeleteAccess {
  batchDeleteViewerMessages: (before: Date) => Promise<number>;
  MESSAGE_DELETE_BATCH_SIZE: number;
}

function batchDelete(job: DataRetentionJob): BatchDeleteAccess {
  return job as unknown as BatchDeleteAccess;
}

async function insertMessage(
  id: string,
  timestamp: Date,
  viewerId = VIEWER_ID,
  channelId = CHANNEL_ID
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageType", "timestamp")
     VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
    [id, `dedup-${id}`, viewerId, channelId, timestamp.toISOString()]
  );
}

async function remainingIds(): Promise<string[]> {
  const rows = await pg.query<{ id: string }>(`SELECT id FROM viewer_channel_messages`);
  // JS 排序，不依賴 DB collation
  return rows.map((row) => row.id).sort();
}

describePg("DataRetentionJob 90 天訊息刪除（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ($1, 'twitch-retention-pg', 'RetentionPg', CURRENT_TIMESTAMP),
              ($2, 'twitch-retention-other-pg', 'RetentionOtherPg', CURRENT_TIMESTAMP)`,
      [VIEWER_ID, OTHER_VIEWER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-channel-retention-pg', 'retentionpg', CURRENT_TIMESTAMP),
              ($2, 'twitch-channel-retention-other-pg', 'retentionotherpg', CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(`DELETE FROM viewer_channel_messages`);
    await pg.exec(`DELETE FROM watch_time_recalc_queue`);
    await pg.exec(`DELETE FROM refresh_token_families`);
    await pg.exec(`DELETE FROM cheer_events`);
    await pg.exec(`DELETE FROM privacy_audit_logs`);
    await pg.exec(`DELETE FROM channels WHERE id LIKE 'channel-orphan-%'`);
    await pg.exec(`DELETE FROM streamers WHERE id = 'streamer-retention-pg'`);
    resetJobStatusForTests();
    mockGuardReturns.length = 0;
  });

  it("嚴格小於 cutoff：cutoff 前 1ms 刪、剛好 cutoff 與之後保留", async () => {
    const cutoff = new Date("2026-09-30T00:00:00.000Z");
    await insertMessage("msg-91d", new Date(cutoff.getTime() - DAY_MS));
    await insertMessage("msg-just-before", new Date(cutoff.getTime() - 1));
    await insertMessage("msg-exactly-cutoff", cutoff);
    await insertMessage("msg-just-after", new Date(cutoff.getTime() + 1));
    await insertMessage("msg-89d", new Date(cutoff.getTime() + DAY_MS));

    const deleted = await batchDelete(new DataRetentionJob()).batchDeleteViewerMessages(cutoff);

    expect(deleted).toBe(2);
    expect(await remainingIds()).toEqual(["msg-89d", "msg-exactly-cutoff", "msg-just-after"]);
  });

  it("全域政策無使用者/頻道過濾：他人的舊訊息照刪、他人的新訊息保留", async () => {
    const cutoff = new Date("2026-09-30T00:00:00.000Z");
    await insertMessage(
      "msg-other-old",
      new Date(cutoff.getTime() - DAY_MS),
      OTHER_VIEWER_ID,
      OTHER_CHANNEL_ID
    );
    await insertMessage(
      "msg-other-recent",
      new Date(cutoff.getTime() + DAY_MS),
      OTHER_VIEWER_ID,
      OTHER_CHANNEL_ID
    );
    await insertMessage("msg-own-recent", new Date(cutoff.getTime() + DAY_MS));

    const deleted = await batchDelete(new DataRetentionJob()).batchDeleteViewerMessages(cutoff);

    expect(deleted).toBe(1);
    expect(await remainingIds()).toEqual(["msg-other-recent", "msg-own-recent"]);
  });

  it("分批刪除跑完所有批次（batch size 2、5 筆舊訊息）且不誤刪新訊息", async () => {
    const cutoff = new Date("2026-09-30T00:00:00.000Z");
    for (let i = 0; i < 5; i++) {
      await insertMessage(`msg-old-${i}`, new Date(cutoff.getTime() - (i + 1) * DAY_MS));
    }
    await insertMessage("msg-recent", new Date(cutoff.getTime() + DAY_MS));

    const job = new DataRetentionJob();
    // replaceProperty：欄位改名時拋錯，不會新增沒人讀的屬性假綠
    jest.replaceProperty(batchDelete(job), "MESSAGE_DELETE_BATCH_SIZE", 2);
    const deleted = await batchDelete(job).batchDeleteViewerMessages(cutoff);

    expect(deleted).toBe(5);
    expect(await remainingIds()).toEqual(["msg-recent"]);
    // 每批刪除筆數 [2, 2, 1]：LIMIT 被拿掉會變 [5]，迴圈提早結束會少批
    const batchSizes = mockGuardReturns
      .filter(([key]) => key === "data-retention:delete-messages")
      .map(([, result]) => result);
    expect(batchSizes).toEqual([2, 2, 1]);
  });

  it("execute() 以 90 天前為截止：91 天前與 90 天+2 小時前刪、89 天前與 90 天-2 小時前保留", async () => {
    const now = Date.now();
    await insertMessage("msg-exec-91d", new Date(now - 91 * DAY_MS));
    await insertMessage("msg-exec-just-over-90d", new Date(now - 90 * DAY_MS - 2 * 60 * 60 * 1000));
    await insertMessage(
      "msg-exec-just-under-90d",
      new Date(now - 90 * DAY_MS + 2 * 60 * 60 * 1000)
    );
    await insertMessage("msg-exec-89d", new Date(now - 89 * DAY_MS));

    // 同輪另外兩條 raw DELETE：recalc queue 只留 7 天內（date < 今天-6 刪）、
    // refresh family 刪 expiresAt 已過者（方向寫反會刪光有效 session）
    const utcDay = (daysAgo: number): string =>
      new Date(now - daysAgo * DAY_MS).toISOString().slice(0, 10);
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
       VALUES ($1, $2, $3::date), ($1, $2, $4::date)`,
      [VIEWER_ID, CHANNEL_ID, utcDay(7), utcDay(5)]
    );
    await pg.exec(
      `INSERT INTO refresh_token_families (id, "viewerId", "expiresAt")
       VALUES ('family-expired', $1, now() - interval '1 hour'),
              ('family-valid', $1, now() + interval '1 hour')`,
      [VIEWER_ID]
    );

    await new DataRetentionJob().execute();

    expect(await remainingIds()).toEqual(["msg-exec-89d", "msg-exec-just-under-90d"]);

    const queueRows = await pg.query<{ date: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date FROM watch_time_recalc_queue`
    );
    expect(queueRows.map((row) => row.date)).toEqual([utcDay(5)]);
    const familyRows = await pg.query<{ id: string }>(`SELECT id FROM refresh_token_families`);
    expect(familyRows.map((row) => row.id)).toEqual(["family-valid"]);

    // runStep 吞步驟錯誤：只看資料在某步壞掉時仍可能綠，job-status 必須全成功
    const status = getJobStatusSnapshot().find((entry) => entry.jobName === "data-retention");
    expect(status).toMatchObject({ lastOutcome: "success", lastSucceeded: 10, lastFailed: 0 });
  });

  it("保留清理步驟：明確停用不動資料，設定後清過期身分/IP 與零參照孤兒頻道，未設走預設", async () => {
    const now = Date.now();
    const old = new Date(now - 40 * DAY_MS).toISOString();
    const recent = new Date(now - DAY_MS).toISOString();
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('streamer-retention-pg', 'twitch-streamer-retention', 'RetentionStreamer', CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO cheer_events (id, "streamerId", "twitchUserId", "userName", bits, "cheeredAt")
       VALUES ('cheer-old', 'streamer-retention-pg', 'fan-old', 'FanOld', 100, $1::timestamp),
              ('cheer-recent', 'streamer-retention-pg', 'fan-recent', 'FanRecent', 50, $2::timestamp)`,
      [old, recent]
    );
    await pg.exec(
      `INSERT INTO privacy_audit_logs (id, "viewerId", action, details, "ipAddress", "userAgent", "timestamp")
       VALUES ('audit-old', $1, 'consent_updated', '{}', '203.0.113.1', 'UA-old', $2::timestamp),
              ('audit-recent', $1, 'consent_updated', '{}', '203.0.113.2', 'UA-recent', $3::timestamp)`,
      [VIEWER_ID, old, recent]
    );
    // 零參照孤兒頻道 vs 有 hourly stats 參照的孤兒頻道
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "isMonitored", "updatedAt")
       VALUES ('channel-orphan-free', 'twitch-orphan-free', 'orphanfree', 'external', false, CURRENT_TIMESTAMP),
              ('channel-orphan-ref', 'twitch-orphan-ref', 'orphanref', 'external', false, CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO channel_hourly_stats
         ("channelId", "dayOfWeek", hour, "totalHours", range, "updatedAt")
       VALUES ('channel-orphan-ref', 1, 0, 1, '7d', CURRENT_TIMESTAMP)`
    );

    const envKeys = [
      "CHEER_IDENTITY_RETENTION_DAYS",
      "PRIVACY_AUDIT_IP_RETENTION_DAYS",
      "ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS",
      "ACCOUNT_DELETION_ANONYMIZE_CHANNELS",
    ] as const;
    const saved = envKeys.map((key) => process.env[key]);
    try {
      process.env.CHEER_IDENTITY_RETENTION_DAYS = "0";
      process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS = "0";
      process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "false";
      // 刪帳頻道匿名化預設啟用且會處理這裡的孤兒頻道，另有專測；
      // 前兩階段停用，隔離三段保留清理的 guard 批數；預設階段
      // 刪掉 env 讓它照預設啟用
      process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS = "false";
      await new DataRetentionJob().execute();
      // 明確停用：三段清理都不發 SQL，資料原封不動；write guard
      // 只有訊息刪除那批（0 筆）
      expect(
        mockGuardReturns
          .filter(([key]) => key === "data-retention:delete-messages")
          .map(([, r]) => r)
      ).toEqual([0]);
      const cheerBefore = await pg.query<{ id: string; twitchUserId: string | null }>(
        `SELECT id, "twitchUserId" FROM cheer_events ORDER BY id`
      );
      expect(cheerBefore).toEqual([
        { id: "cheer-old", twitchUserId: "fan-old" },
        { id: "cheer-recent", twitchUserId: "fan-recent" },
      ]);
      expect(
        await pg.query(
          `SELECT id, "channelName" FROM channels WHERE id LIKE 'channel-orphan-%' ORDER BY id`
        )
      ).toEqual([
        { id: "channel-orphan-free", channelName: "orphanfree" },
        { id: "channel-orphan-ref", channelName: "orphanref" },
      ]);

      process.env.CHEER_IDENTITY_RETENTION_DAYS = "30";
      process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS = "30";
      process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "true";
      mockGuardReturns.length = 0;
      resetJobStatusForTests();
      await new DataRetentionJob().execute();

      // 訊息刪除 0 + 三段清理各 1 筆，證明步驟真的接上
      expect(
        mockGuardReturns
          .filter(([key]) => key === "data-retention:delete-messages")
          .map(([, r]) => r)
      ).toEqual([0, 1, 1, 1]);
      const cheerAfter = await pg.query<{
        id: string;
        twitchUserId: string | null;
        userName: string | null;
        isAnonymous: boolean;
        bits: number;
      }>(
        `SELECT id, "twitchUserId", "userName", "isAnonymous", bits FROM cheer_events ORDER BY id`
      );
      expect(cheerAfter).toEqual([
        { id: "cheer-old", twitchUserId: null, userName: null, isAnonymous: true, bits: 100 },
        {
          id: "cheer-recent",
          twitchUserId: "fan-recent",
          userName: "FanRecent",
          isAnonymous: false,
          bits: 50,
        },
      ]);
      const auditAfter = await pg.query<{ id: string; ipAddress: string | null }>(
        `SELECT id, "ipAddress" FROM privacy_audit_logs ORDER BY id`
      );
      expect(auditAfter).toEqual([
        { id: "audit-old", ipAddress: null },
        { id: "audit-recent", ipAddress: "203.0.113.2" },
      ]);
      const orphanAfter = await pg.query<{ id: string }>(
        `SELECT id FROM channels WHERE id LIKE 'channel-orphan-%'`
      );
      expect(orphanAfter).toEqual([{ id: "channel-orphan-ref" }]);
      const status = getJobStatusSnapshot().find((entry) => entry.jobName === "data-retention");
      expect(status).toMatchObject({ lastOutcome: "success", lastSucceeded: 10, lastFailed: 0 });

      // env 未設走定案預設（365/90 天、孤兒清除啟用）
      await pg.exec(
        `INSERT INTO cheer_events (id, "streamerId", "twitchUserId", "userName", bits, "cheeredAt")
         VALUES ('cheer-400d', 'streamer-retention-pg', 'fan-400d', 'Fan400d', 10, $1::timestamp)`,
        [new Date(now - 400 * DAY_MS).toISOString()]
      );
      await pg.exec(
        `INSERT INTO privacy_audit_logs (id, "viewerId", action, details, "ipAddress", "userAgent", "timestamp")
         VALUES ('audit-100d', $1, 'consent_updated', '{}', '203.0.113.3', 'UA-100d', $2::timestamp)`,
        [VIEWER_ID, new Date(now - 100 * DAY_MS).toISOString()]
      );
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "isMonitored", "updatedAt")
         VALUES ('channel-orphan-default', 'twitch-orphan-default', 'orphandefault', 'external', false, CURRENT_TIMESTAMP)`
      );
      for (const key of envKeys) delete process.env[key];
      resetJobStatusForTests();
      await new DataRetentionJob().execute();
      const cheerDefault = await pg.query<{ twitchUserId: string | null }>(
        `SELECT "twitchUserId" FROM cheer_events WHERE id = 'cheer-400d'`
      );
      expect(cheerDefault).toEqual([{ twitchUserId: null }]);
      const auditDefault = await pg.query<{ ipAddress: string | null }>(
        `SELECT "ipAddress" FROM privacy_audit_logs WHERE id = 'audit-100d'`
      );
      expect(auditDefault).toEqual([{ ipAddress: null }]);
      expect(
        await pg.query(`SELECT id FROM channels WHERE id = 'channel-orphan-default'`)
      ).toHaveLength(0);
      // 匿名化未設 env 走預設啟用：有參照刪不掉的孤兒頻道被匿名化
      const anonymizedRef = await pg.query<{ twitchChannelId: string }>(
        `SELECT "twitchChannelId" FROM channels WHERE id = 'channel-orphan-ref'`
      );
      expect(anonymizedRef).toEqual([{ twitchChannelId: "DELETED_CHANNEL_channel-orphan-ref" }]);
      const defaultStatus = getJobStatusSnapshot().find(
        (entry) => entry.jobName === "data-retention"
      );
      expect(defaultStatus).toMatchObject({
        lastOutcome: "success",
        lastSucceeded: 10,
        lastFailed: 0,
      });
    } finally {
      envKeys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    }
  });
});
