/**
 * 帳號刪除 raw SQL 的真 PostgreSQL 整合測試（第 6 輪審查 ADV，rescore-2 #39）。
 *
 * viewer-summary-privacy.pg.test.ts 已涵蓋大部分匿名化斷言；本檔補
 * 它抓不到的：token 三種歸屬列（OR 改 AND）、無 streamer 分支、
 * recalc queue、RETURNING 回傳值真的被用（撤銷/刪檔參數）、旁觀者。
 * executeAnonymization 的 raw 語句——token
 * DELETE ... RETURNING 的 viewerId OR streamerId、export_jobs
 * DELETE ... RETURNING、summary scrub 的 UPDATE ... FROM ... IN 清單、
 * watch_time_recalc_queue DELETE、預刪訊息分批——條件寫反（OR 變 AND、
 * IN 變 NOT IN）都驗不到。這支在 TEST_POSTGRES_URL 有設定時才執行
 * （CI 已設 postgres:17 service），在獨立 schema 重放 migrations
 * 建表，走 executeAnonymization 真碼路徑；只 mock post-commit 副作用
 * （socket 斷線、token 撤銷網路呼叫、快取、匯出暫存清理、lookup 快取）。
 * 本機可用 PGlite socket server 驗證（--runInBand；單底層連線，
 * 鎖互斥驗不到，最終以 CI postgres:17 為準）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("acct_del_pg")
);

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: { disconnectViewerSockets: jest.fn() },
}));
jest.mock("../twitch-token-revocation", () => ({
  revokeTwitchTokensBestEffort: jest.fn(async () => undefined),
}));
jest.mock("../viewer-message.repository", () => ({
  viewerMessageRepository: { invalidateViewerLookupCache: jest.fn() },
}));
jest.mock("../viewer-auth-snapshot.service", () => ({
  refreshViewerAuthSnapshot: jest.fn(),
}));
jest.mock("../data-export.service", () => ({
  dataExportService: { removeExportTempDirsForJobs: jest.fn(async () => undefined) },
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn(async () => undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { AccountDeletionService } from "../account-deletion.service";
import { revokeTwitchTokensBestEffort } from "../twitch-token-revocation";
import { dataExportService } from "../data-export.service";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const pg = createPgTestDb("acct_del_pg");
const service = new AccountDeletionService();

const VIEWER_ID = "viewer-acct-pg";
const VIEWER2_ID = "viewer-acct2-pg";
const OTHER_ID = "viewer-acct-other-pg";
const STREAMER_ID = "streamer-acct-pg";
const OTHER_STREAMER_ID = "streamer-acct-other-pg";
const CHANNEL_ID = "channel-acct-a-pg";
const OTHER_CHANNEL_ID = "channel-acct-b-pg";
const CHANNEL2_ID = "channel-acct-c-pg";
const TWITCH_ID = "twitch-acct-pg";

async function seedDeletionRequest(viewerId: string): Promise<void> {
  await pg.exec(
    `INSERT INTO deletion_requests (id, "viewerId", "executionScheduledAt", status)
     VALUES ($1, $2, now() - interval '1 hour', 'pending')`,
    [`delreq-${viewerId}`, viewerId]
  );
}

async function insertMessage(id: string, viewerId: string, channelId: string): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageText", "messageType", "timestamp")
     VALUES ($1, $2, $3, $4, 'hi', 'CHAT', CURRENT_TIMESTAMP)`,
    [id, `dedup-${id}`, viewerId, channelId]
  );
}

describePg("executeAnonymization（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "tokenVersion", "consentedAt",
                            "consentVersion", "updatedAt")
       VALUES ($1, $4, 'AcctPg', 3, CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP),
              ($2, 'twitch-acct2-pg', 'Acct2Pg', 0, CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP),
              ($3, 'twitch-acct-other-pg', 'AcctOtherPg', 0, CURRENT_TIMESTAMP, 1,
               CURRENT_TIMESTAMP)`,
      [VIEWER_ID, VIEWER2_ID, OTHER_ID, TWITCH_ID]
    );
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", email, "updatedAt")
       VALUES ($1, $3, 'AcctPg', 'acct@example.invalid', CURRENT_TIMESTAMP),
              ($2, 'twitch-acct-other-pg', 'AcctOtherPg', NULL, CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID, TWITCH_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", source,
                             "isMonitored", "updatedAt")
       VALUES ($1, $3, 'acctpg', $4, 'platform', true, CURRENT_TIMESTAMP),
              ($2, 'twitch-chan-acct-other-pg', 'acctotherpg', $5, 'platform', true,
               CURRENT_TIMESTAMP),
              ($6, 'twitch-chan-acct2-pg', 'acct2pg', $4, 'platform', true,
               CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID, TWITCH_ID, STREAMER_ID, OTHER_STREAMER_ID, CHANNEL2_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(
      `TRUNCATE TABLE viewer_channel_messages, viewer_channel_message_daily_aggs,
         viewer_channel_daily_stats, viewer_channel_lifetime_stats,
         viewer_channel_summary, export_jobs, viewer_message_clear_markers,
         twitch_tokens, watch_time_recalc_queue, cheer_events, cheer_daily_agg,
         clips, videos, streamer_setting_templates, subscription_snapshots,
         user_follows, extension_heartbeat_dedups, viewer_dashboard_layouts,
         viewer_privacy_consents, privacy_audit_logs, deletion_requests,
         channel_daily_stats`
    );
  });

  it("viewer+streamer 一併匿名化：raw DELETE/UPDATE 範圍正確、他人資料不動", async () => {
    await seedDeletionRequest(VIEWER_ID);
    await insertMessage("msg-acct-1", VIEWER_ID, CHANNEL_ID);
    await insertMessage("msg-acct-2", VIEWER_ID, OTHER_CHANNEL_ID);
    await insertMessage("msg-acct-other", OTHER_ID, CHANNEL_ID);
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "viewerId", "streamerId", "accessToken",
                                  "refreshToken", "updatedAt")
       VALUES ('token-viewer-only', 'viewer', $1, NULL, 'enc-a', 'enc-ar', CURRENT_TIMESTAMP),
              ('token-streamer-only', 'streamer', NULL, $2, 'enc-b', 'enc-br', CURRENT_TIMESTAMP),
              ('token-both', 'streamer', $1, $2, 'enc-c', NULL, CURRENT_TIMESTAMP),
              ('token-other', 'streamer', $3, $4, 'enc-d', 'enc-dr', CURRENT_TIMESTAMP)`,
      [VIEWER_ID, STREAMER_ID, OTHER_ID, OTHER_STREAMER_ID]
    );
    const exportFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "adv-acct-")), "acct.zip");
    fs.writeFileSync(exportFile, "zip");
    await pg.exec(
      `INSERT INTO export_jobs (id, "viewerId", status, "downloadPath")
       VALUES ('export-acct-1', $1, 'completed', $3),
              ('export-acct-2', $1, 'pending', NULL),
              ('export-acct-other', $2, 'completed', '/nonexistent-adv/other.zip')`,
      [VIEWER_ID, OTHER_ID, exportFile]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
          "messageCount", "updatedAt")
       VALUES ($1, $3, 'acctpg', 'AcctPg', 'https://example.invalid/a.png', false, 5,
               CURRENT_TIMESTAMP),
              ($2, $3, 'oldacctpg', 'OldName', 'https://example.invalid/old.png', false, 7,
               CURRENT_TIMESTAMP),
              ($2, $5, 'oldacct2pg', 'OldName2', 'https://example.invalid/old2.png', false, 7,
               CURRENT_TIMESTAMP),
              ($2, $4, 'acctotherpg', 'KeepName', 'https://example.invalid/keep.png', false, 7,
               CURRENT_TIMESTAMP)`,
      [VIEWER_ID, OTHER_ID, CHANNEL_ID, OTHER_CHANNEL_ID, CHANNEL2_ID]
    );
    await pg.exec(
      `INSERT INTO channel_daily_stats (id, "channelId", date, "subsTotal", "subsDelta", "updatedAt")
       VALUES ('cds-acct', $1, '2026-06-01 00:00:00'::timestamp, 100, 5, CURRENT_TIMESTAMP),
              ('cds-other', $2, '2026-06-01 00:00:00'::timestamp, 50, 2, CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
       VALUES ($1, $3, '2026-06-01'::date), ($2, $3, '2026-06-01'::date)`,
      [VIEWER_ID, OTHER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt", "createdAt")
       VALUES ('marker-acct', $1, NULL, clock_timestamp(), clock_timestamp()),
              ('marker-acct-other', $2, NULL, clock_timestamp(), clock_timestamp())`,
      [VIEWER_ID, OTHER_ID]
    );
    await pg.exec(
      `INSERT INTO cheer_events (id, "streamerId", "twitchUserId", "userName", bits, message,
                                 "isAnonymous", "cheeredAt")
       VALUES ('cheer-own-stream', $1, 'someone', 'Someone', 10, 'gg', false, CURRENT_TIMESTAMP),
              ('cheer-as-viewer', $2, $3, 'AcctPg', 200, 'secret hi', false, CURRENT_TIMESTAMP),
              ('cheer-other', $2, 'twitch-acct-other-pg', 'AcctOtherPg', 30, 'yo', false,
               CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID, TWITCH_ID]
    );
    await pg.exec(
      `INSERT INTO cheer_daily_agg ("streamerId", date, "totalBits", "eventCount", "updatedAt")
       VALUES ($1, '2026-06-01', 10, 1, CURRENT_TIMESTAMP),
              ($2, '2026-06-01', 230, 2, CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO clips (id, "twitchClipId", "streamerId", "creatorId", "creatorName", title,
                          url, "viewCount", duration, "createdAt")
       VALUES ('clip-own', 'tw-clip-own', $1, 'someone', 'Someone', 'own',
               'https://example.invalid/own', 1, 10, CURRENT_TIMESTAMP),
              ('clip-created', 'tw-clip-created', $2, $3, 'AcctPg', 'created',
               'https://example.invalid/created', 1, 10, CURRENT_TIMESTAMP),
              ('clip-other', 'tw-clip-other', $2, 'twitch-acct-other-pg', 'AcctOtherPg', 'other',
               'https://example.invalid/other', 1, 10, CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID, TWITCH_ID]
    );
    await pg.exec(
      `INSERT INTO videos (id, "twitchVideoId", "streamerId", title, url, "viewCount", duration,
                           type, "createdAt", "publishedAt")
       VALUES ('video-own', 'tw-video-own', $1, 'own', 'https://example.invalid/vown', 1,
               '1h0m0s', 'archive', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
              ('video-other', 'tw-video-other', $2, 'other', 'https://example.invalid/vother', 1,
               '1h0m0s', 'archive', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO streamer_setting_templates (id, "streamerId", "templateName", "updatedAt")
       VALUES ('tpl-own', $1, 'own', CURRENT_TIMESTAMP),
              ('tpl-other', $2, 'other', CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO subscription_snapshots (id, "streamerId", "snapshotDate")
       VALUES ('snap-own', $1, CURRENT_TIMESTAMP), ('snap-other', $2, CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       VALUES ('follow-viewer', $1, 'viewer', $3),
              ('follow-streamer', $2, 'streamer', $4),
              ('follow-other', $5, 'viewer', $3)`,
      [VIEWER_ID, STREAMER_ID, CHANNEL_ID, OTHER_CHANNEL_ID, OTHER_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_message_daily_aggs
         (id, "viewerId", "channelId", date, "totalMessages", "updatedAt")
       VALUES ('agg-acct', $1, $2, '2026-06-01 00:00:00'::timestamp, 2, CURRENT_TIMESTAMP)`,
      [VIEWER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", "updatedAt")
       VALUES ('daily-acct', $1, $2, '2026-06-01 00:00:00'::timestamp, 100, CURRENT_TIMESTAMP)`,
      [VIEWER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats (id, "viewerId", "channelId", "updatedAt")
       VALUES ('life-acct', $1, $2, CURRENT_TIMESTAMP)`,
      [VIEWER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO extension_heartbeat_dedups
         (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds")
       VALUES ('hb-acct', 'dedup-hb-acct', $1, $2, CURRENT_TIMESTAMP, 30)`,
      [VIEWER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_dashboard_layouts (id, "viewerId", "channelId", layout, "updatedAt")
       VALUES ('layout-acct', $1, $2, '{}', CURRENT_TIMESTAMP)`,
      [VIEWER_ID, CHANNEL_ID]
    );
    await pg.exec(
      `INSERT INTO viewer_privacy_consents (id, "viewerId", "updatedAt")
       VALUES ('consent-acct', $1, CURRENT_TIMESTAMP)`,
      [VIEWER_ID]
    );
    await pg.exec(
      `INSERT INTO privacy_audit_logs (id, "viewerId", action, details, "ipAddress", "userAgent")
       VALUES ('audit-old', $1, 'consent_accepted', '{}', '203.0.113.1', 'UA')`,
      [VIEWER_ID]
    );

    const result = await service.executeAnonymization(VIEWER_ID);
    expect(result.success).toBe(true);
    expect(result.deletedCounts).toMatchObject({
      messages: 2,
      dashboardLayouts: 1,
      privacyConsent: true,
      tokens: 3,
      dailyStats: 1,
      lifetimeStats: 1,
      summaries: 1,
      messageAggs: 1,
      follows: 2,
      heartbeatDedups: 1,
      exportJobs: 2,
      settingTemplates: 1,
      subscriptionSnapshots: 1,
      videos: 1,
      clips: 1,
      cheerEvents: 1,
      cheerDailyAggs: 1,
      anonymizedCheers: 1,
      streamerAnonymized: true,
      exportFilesDeleted: 1,
    });

    // RETURNING 真的被用：撤銷收到三列 token 的五個值、暫存清理收到
    // 兩個 job id、匯出檔真的被刪（順序不保證，排序後比）
    const revokeMock = revokeTwitchTokensBestEffort as jest.Mock;
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect([...revokeMock.mock.calls[0][0]].sort()).toEqual([
      "enc-a",
      "enc-ar",
      "enc-b",
      "enc-br",
      "enc-c",
    ]);
    const tempDirMock = dataExportService.removeExportTempDirsForJobs as jest.Mock;
    expect([...tempDirMock.mock.calls[0][0]].sort()).toEqual(["export-acct-1", "export-acct-2"]);
    expect(fs.existsSync(exportFile)).toBe(false);

    const viewer = await pg.query<Record<string, unknown>>(
      `SELECT "twitchUserId", "isAnonymized", "tokenVersion", "consentedAt"
       FROM viewers WHERE id = $1`,
      [VIEWER_ID]
    );
    expect(viewer[0]).toMatchObject({ isAnonymized: true, tokenVersion: 4, consentedAt: null });
    expect(String(viewer[0].twitchUserId)).toMatch(/^DELETED_USER_/);
    const streamer = await pg.query<Record<string, unknown>>(
      `SELECT "twitchUserId", email FROM streamers WHERE id = $1`,
      [STREAMER_ID]
    );
    expect(streamer[0]).toEqual({ twitchUserId: viewer[0].twitchUserId, email: null });

    const channels = await pg.query<Record<string, unknown>>(
      `SELECT id, "streamerId", source, "isMonitored" FROM channels ORDER BY id`
    );
    expect(channels).toEqual([
      { id: CHANNEL_ID, streamerId: null, source: "external", isMonitored: true },
      {
        id: OTHER_CHANNEL_ID,
        streamerId: OTHER_STREAMER_ID,
        source: "platform",
        isMonitored: true,
      },
      { id: CHANNEL2_ID, streamerId: null, source: "external", isMonitored: true },
    ]);

    // 他人摘要：本頻道 scrub 回頻道名+空頭像、無關頻道不動
    const summaries = await pg.query<Record<string, unknown>>(
      `SELECT "channelId", "channelName", "displayName", "avatarUrl" FROM viewer_channel_summary
       WHERE "viewerId" = $1 ORDER BY "channelId"`,
      [OTHER_ID]
    );
    expect(summaries).toEqual([
      // displayName 取 channels 現名（acctpg/acct2pg）、summary 自己的
      // channelName 舊名不動；兩頻道各取各的（漏 vcs.channelId = c.id
      // 的 cross join 會串名）
      { channelId: CHANNEL_ID, channelName: "oldacctpg", displayName: "acctpg", avatarUrl: "" },
      {
        channelId: OTHER_CHANNEL_ID,
        channelName: "acctotherpg",
        displayName: "KeepName",
        avatarUrl: "https://example.invalid/keep.png",
      },
      { channelId: CHANNEL2_ID, channelName: "oldacct2pg", displayName: "acct2pg", avatarUrl: "" },
    ]);

    const remaining = await pg.query<Record<string, string>>(
      `SELECT
         (SELECT string_agg(id, ',' ORDER BY id) FROM twitch_tokens) AS tokens,
         (SELECT string_agg(id, ',' ORDER BY id) FROM export_jobs) AS exports,
         (SELECT string_agg("viewerId", ',' ORDER BY "viewerId")
            FROM watch_time_recalc_queue) AS queue,
         (SELECT string_agg(id, ',' ORDER BY id) FROM viewer_message_clear_markers) AS markers,
         (SELECT string_agg(id, ',' ORDER BY id) FROM viewer_channel_messages) AS messages,
         (SELECT string_agg(id, ',' ORDER BY id) FROM user_follows) AS follows`
    );
    expect(remaining[0]).toEqual({
      tokens: "token-other",
      exports: "export-acct-other",
      queue: OTHER_ID,
      markers: "marker-acct-other",
      messages: "msg-acct-other",
      follows: "follow-other",
    });

    const cheers = await pg.query<Record<string, unknown>>(
      `SELECT id, "twitchUserId", "userName", message, bits, "isAnonymous"
       FROM cheer_events ORDER BY id`
    );
    expect(cheers).toEqual([
      {
        id: "cheer-as-viewer",
        twitchUserId: null,
        userName: null,
        message: null,
        bits: 200,
        isAnonymous: true,
      },
      {
        id: "cheer-other",
        twitchUserId: "twitch-acct-other-pg",
        userName: "AcctOtherPg",
        message: "yo",
        bits: 30,
        isAnonymous: false,
      },
    ]);
    const clips = await pg.query<Record<string, unknown>>(
      `SELECT id, "creatorId", "creatorName" FROM clips ORDER BY id`
    );
    expect(clips).toEqual([
      { id: "clip-created", creatorId: null, creatorName: null },
      { id: "clip-other", creatorId: "twitch-acct-other-pg", creatorName: "AcctOtherPg" },
    ]);
    const cds = await pg.query<Record<string, unknown>>(
      `SELECT id, "subsTotal", "subsDelta" FROM channel_daily_stats ORDER BY id`
    );
    expect(cds).toEqual([
      { id: "cds-acct", subsTotal: null, subsDelta: null },
      { id: "cds-other", subsTotal: 50, subsDelta: 2 },
    ]);

    const request = await pg.query<{ status: string }>(
      `SELECT status FROM deletion_requests WHERE "viewerId" = $1`,
      [VIEWER_ID]
    );
    expect(request).toEqual([{ status: "executed" }]);
    const audits = await pg.query<Record<string, unknown>>(
      `SELECT action, "ipAddress", "userAgent" FROM privacy_audit_logs ORDER BY action`
    );
    expect(audits).toEqual([
      { action: "account_deleted", ipAddress: null, userAgent: null },
      { action: "consent_accepted", ipAddress: null, userAgent: null },
    ]);
  });

  it("無 streamer 列：token 只按 viewerId 刪（另一條 raw 分支）", async () => {
    await seedDeletionRequest(VIEWER2_ID);
    await insertMessage("msg-acct2", VIEWER2_ID, CHANNEL_ID);
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "viewerId", "streamerId", "accessToken",
                                  "refreshToken", "updatedAt")
       VALUES ('token-acct2', 'viewer', $1, NULL, 'enc-e', NULL, CURRENT_TIMESTAMP),
              ('token-keep', 'streamer', NULL, $2, 'enc-f', NULL, CURRENT_TIMESTAMP)`,
      [VIEWER2_ID, OTHER_STREAMER_ID]
    );

    const result = await service.executeAnonymization(VIEWER2_ID);
    expect(result.success).toBe(true);
    expect(result.deletedCounts).toMatchObject({
      messages: 1,
      tokens: 1,
      streamerAnonymized: false,
    });
    const tokens = await pg.query<{ id: string }>(`SELECT id FROM twitch_tokens`);
    expect(tokens).toEqual([{ id: "token-keep" }]);
  });

  it("主 tx 失敗整筆回滾：viewer 未匿名、token 還在、請求回 pending、不撤銷", async () => {
    // 用 OTHER（前案未匿名化）+ 暫時 CHECK 讓稽核寫入失敗
    await seedDeletionRequest(OTHER_ID);
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "viewerId", "streamerId", "accessToken",
                                  "refreshToken", "updatedAt")
       VALUES ('token-rollback', 'viewer', $1, NULL, 'enc-g', NULL, CURRENT_TIMESTAMP)`,
      [OTHER_ID]
    );
    (revokeTwitchTokensBestEffort as jest.Mock).mockClear();
    await pg.exec(
      `ALTER TABLE privacy_audit_logs
         ADD CONSTRAINT adv_block_account_deleted CHECK (action <> 'account_deleted')`
    );
    try {
      await expect(service.executeAnonymization(OTHER_ID)).rejects.toThrow();
    } finally {
      await pg.exec(`ALTER TABLE privacy_audit_logs DROP CONSTRAINT adv_block_account_deleted`);
    }
    const viewer = await pg.query<{ isAnonymized: boolean }>(
      `SELECT "isAnonymized" FROM viewers WHERE id = $1`,
      [OTHER_ID]
    );
    expect(viewer).toEqual([{ isAnonymized: false }]);
    const tokens = await pg.query<{ id: string }>(`SELECT id FROM twitch_tokens`);
    expect(tokens).toEqual([{ id: "token-rollback" }]);
    const request = await pg.query<{ status: string }>(
      `SELECT status FROM deletion_requests WHERE "viewerId" = $1`,
      [OTHER_ID]
    );
    expect(request).toEqual([{ status: "pending" }]);
    expect(revokeTwitchTokensBestEffort).not.toHaveBeenCalled();
  });
});
