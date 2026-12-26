/**
 * 摘要重建、清除訊息、刪帳匿名化與刪帳/flush 雙連線互斥的真 PostgreSQL
 * 整合測試（第 6 輪審查 VM，TEST-1）。
 *
 * 單元測試 mock 掉 prisma，persistSummaryRows 的 insert/update/delete 分流、
 * fetchSummaryRows 的來源聯集、clearMessageData 的衍生統計歸零、
 * executeAnonymization 的整批刪除/匿名化 SQL 都驗不到語意；刪帳與 flush
 * 的 FOR SHARE / UPDATE viewers 互斥（M6 invariant）更需要兩條真連線。
 * 這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，走公開入口
 * refreshViewerChannelSummaryForViewer / syncSummaryStatsFromLifetime /
 * getFollowedChannels / ViewerPrivacyController / AccountDeletionService /
 * ViewerMessageRepository。
 *
 * 本機 PGlite socket 是單一底層連線（見 test-helpers/pg-test-db.ts），
 * 互斥測試先以 pg_backend_pid() 探測：兩條連線同 pid 時無法驗證鎖行為，
 * 該案例只記錄並跳過斷言，最終以 CI postgres:17 為準。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("summary_pg")
);

import { Client } from "pg";
import type { Request, Response } from "express";

import { CacheTags } from "../../../constants";
import { prisma } from "../../../db/prisma";
import { cacheManager } from "../../../utils/cache-manager";
import { AccountDeletionService } from "../../../services/account-deletion.service";
import { createPgTestDb, describePg, TEST_POSTGRES_URL } from "../../../../test-helpers/pg-test-db";
import { ViewerMessageRepository } from "../../../services/viewer-message.repository";
import { ViewerPrivacyController } from "../viewer-privacy.controller";
import {
  getFollowedChannels,
  refreshViewerChannelSummaryForViewer,
  syncSummaryStatsFromLifetime,
} from "../viewer.service";
import { scheduleSummaryStatsSync } from "../viewer-summary-refresh.service";

/**
 * AEO（rescore-2 #51）：等 getFollowedChannels 觸發的背景
 * scheduleSummaryStatsSync 落地，避免 teardown 競態。取代固定
 * setTimeout(100)：scheduleSummaryStatsSync 有 pending 去重，進行中
 * 回同一 promise、已完成則落在 5 分鐘節流窗內直接 resolve；就算
 * 背景同步未被觸發，這裡啟動的一次也冪等且被等完。注意同步內部
 * 吞錯，await 只保證落地、不證明同步成功或有被觸發。
 */
async function waitForBackgroundSummarySync(viewerId: string): Promise<void> {
  await scheduleSummaryStatsSync(viewerId);
}

const pg = createPgTestDb("summary_pg");

function dayKey(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function insertViewer(id: string): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, id]
  );
}

async function insertChannel(id: string, name: string, source = "platform"): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, name, source]
  );
}

async function insertLifetime(
  viewerId: string,
  channelId: string,
  watchMinutes: number,
  messages: number,
  lastWatchedDaysAgo: number | null = null
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_lifetime_stats
       (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages",
        "lastWatchedAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6::timestamp, CURRENT_TIMESTAMP)`,
    [
      `lifetime-${viewerId}-${channelId}`,
      viewerId,
      channelId,
      watchMinutes,
      messages,
      lastWatchedDaysAgo === null ? null : `${dayKey(lastWatchedDaysAgo)} 12:00:00`,
    ]
  );
}

async function insertSummary(
  viewerId: string,
  channelId: string,
  watchMin: number,
  messages: number,
  updatedAt = "CURRENT_TIMESTAMP"
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_summary
       ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
        "totalWatchMin", "messageCount", "updatedAt")
     VALUES ($1, $2, $3, $3, '', false, $4, $5, ${updatedAt})`,
    [viewerId, channelId, `name-${channelId}`, watchMin, messages]
  );
}

interface SummaryRow {
  channelId: string;
  channelName: string;
  displayName: string;
  isLive: boolean;
  totalWatchMin: number;
  messageCount: number;
  followedAt: Date | null;
}

async function summaryRows(viewerId: string): Promise<SummaryRow[]> {
  return pg.query<SummaryRow>(
    `SELECT "channelId", "channelName", "displayName", "isLive",
            "totalWatchMin", "messageCount", "followedAt"
       FROM viewer_channel_summary WHERE "viewerId" = $1 ORDER BY "channelId"`,
    [viewerId]
  );
}

async function countWhere(table: string, column: string, value: string): Promise<number> {
  const rows = await pg.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${table} WHERE "${column}" = $1`,
    [value]
  );
  return Number(rows[0].count);
}

describePg("摘要重建 / 清除訊息 / 刪帳（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  describe("摘要重建 refreshViewerChannelSummaryForViewer", () => {
    const VIEWER = "viewer-summary-pg";
    const CH_A = "channel-summary-a";
    const CH_B = "channel-summary-b";
    const CH_C = "channel-summary-c";
    const CH_D = "channel-summary-d";

    beforeAll(async () => {
      await insertViewer(VIEWER);
      await pg.exec(
        `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
         VALUES ('streamer-summary-a', 'twitch-streamer-summary-a', 'StreamerA',
                 'https://example.com/a.png', CURRENT_TIMESTAMP)`
      );
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", "isLive",
                               "currentViewerCount", "currentGameName", "updatedAt")
         VALUES ($1, 'twitch-channel-summary-a', 'summaryachannel', 'streamer-summary-a',
                 true, 42, 'GameA', CURRENT_TIMESTAMP)`,
        [CH_A]
      );
      await insertChannel(CH_B, "summarybchannel", "external");
      await insertChannel(CH_C, "summarycchannel");
      await insertChannel(CH_D, "summarydchannel");

      // A：lifetime 120 分/18 則，daily 合計 7260 秒（121 分）；舊 summary 列待更新
      await insertLifetime(VIEWER, CH_A, 120, 18, 1);
      for (const [daysAgo, seconds] of [
        [1, 3600],
        [0, 3660],
      ] as const) {
        await pg.exec(
          `INSERT INTO viewer_channel_daily_stats
             (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
           VALUES ($1, $2, $3, $4::timestamp, $5, 'extension', CURRENT_TIMESTAMP)`,
          [`daily-summary-a-${daysAgo}`, VIEWER, CH_A, `${dayKey(daysAgo)} 00:00:00`, seconds]
        );
      }
      await insertSummary(VIEWER, CH_A, 10, 1);
      // B：只有 lifetime（summary 待 insert）；C：只有追蹤；D：只有過期 summary（待 delete）
      await insertLifetime(VIEWER, CH_B, 30, 2, 2);
      await pg.exec(
        `INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
         VALUES ('follow-summary-a', $1, 'viewer', $2, $3::timestamp),
                ('follow-summary-c', $1, 'viewer', $4, $5::timestamp)`,
        [VIEWER, CH_A, `${dayKey(40)} 00:00:00`, CH_C, `${dayKey(10)} 00:00:00`]
      );
      await insertSummary(VIEWER, CH_D, 5, 5, "CURRENT_TIMESTAMP - INTERVAL '1 day'");
    });

    it("insert/update/delete 分流，數值以 lifetime 為準，過期列刪除", async () => {
      await refreshViewerChannelSummaryForViewer(VIEWER);

      const rows = await summaryRows(VIEWER);
      expect(rows.map((r) => r.channelId)).toEqual([CH_A, CH_B, CH_C]);
      const byChannel = new Map(rows.map((r) => [r.channelId, r]));
      // persist 階段以 lifetime 覆寫 build 的 GREATEST(lifetime, daily)：120 而非 121
      expect(byChannel.get(CH_A)).toMatchObject({
        channelName: "summaryachannel",
        displayName: "StreamerA",
        // AEP #53：summary isLive 停維護，刷新不再把 channels 的 true 寫入
        isLive: false,
        totalWatchMin: 120,
        messageCount: 18,
      });
      expect(byChannel.get(CH_A)!.followedAt).not.toBeNull();
      expect(byChannel.get(CH_B)).toMatchObject({ totalWatchMin: 30, messageCount: 2 });
      expect(byChannel.get(CH_C)).toMatchObject({ totalWatchMin: 0, messageCount: 0 });
      expect(byChannel.get(CH_C)!.followedAt).not.toBeNull();
    });

    it("重跑冪等；syncSummaryStatsFromLifetime 只上修 watch、message 直接同步", async () => {
      await refreshViewerChannelSummaryForViewer(VIEWER);
      expect(await summaryRows(VIEWER)).toHaveLength(3);

      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
            SET "totalWatchTimeMinutes" = 150, "totalMessages" = 25
          WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER, CH_A]
      );
      await syncSummaryStatsFromLifetime(VIEWER);
      let rowA = (await summaryRows(VIEWER)).find((r) => r.channelId === CH_A)!;
      expect(rowA).toMatchObject({ totalWatchMin: 150, messageCount: 25 });

      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
            SET "totalWatchTimeMinutes" = 100, "totalMessages" = 20
          WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER, CH_A]
      );
      await syncSummaryStatsFromLifetime(VIEWER);
      rowA = (await summaryRows(VIEWER)).find((r) => r.channelId === CH_A)!;
      // watch 走 GREATEST 不下降；messageCount 直接覆寫可下降（清除訊息後歸零靠這條）
      expect(rowA).toMatchObject({ totalWatchMin: 150, messageCount: 20 });
    });

    it("getFollowedChannels 來源聯集：無 summary 列的頻道也出現", async () => {
      const viewer = "viewer-summary-union";
      await insertViewer(viewer);
      // A 只有舊 summary；B 只有 lifetime；C 只有 daily；D 只有追蹤
      await insertSummary(viewer, CH_A, 7, 3);
      await insertLifetime(viewer, CH_B, 45, 9, 1);
      await pg.exec(
        `INSERT INTO viewer_channel_daily_stats
           (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
         VALUES ('daily-union-c', $1, $2, $3::timestamp, 3720, 'extension', CURRENT_TIMESTAMP)`,
        [viewer, CH_C, `${dayKey(1)} 00:00:00`]
      );
      await pg.exec(
        `INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
         VALUES ('follow-union-d', $1, 'viewer', $2, CURRENT_TIMESTAMP)`,
        [viewer, CH_D]
      );

      const channels = await getFollowedChannels(viewer);
      const byId = new Map(channels.map((c) => [c.id, c]));
      expect([...byId.keys()].sort()).toEqual([CH_A, CH_B, CH_C, CH_D].sort());
      expect(byId.get(CH_B)).toMatchObject({ totalWatchMinutes: 45, messageCount: 9 });
      // daily 3720 秒 FLOOR 取整 62 分
      expect(byId.get(CH_C)).toMatchObject({ totalWatchMinutes: 62 });
      await waitForBackgroundSummarySync(viewer);
    });

    // 第 6 輪審查 WB（PERF-1）：daily 加總獨立快取只掛 viewer tag；
    // 舊頻道 daily 加總大於 lifetime 時顯示不倒退（不可只算近期頻道）
    it("daily 加總快取：清 VIEWER_CHANNELS 不重算，清 viewer tag 才重算（WB）", async () => {
      const viewer = "viewer-summary-daily-cache";
      await insertViewer(viewer);
      await insertLifetime(viewer, CH_A, 10, 1, 30);
      // 30 天前的 daily 合計 7260 秒 = 121 分，遠大於 lifetime 10 分
      await pg.exec(
        `INSERT INTO viewer_channel_daily_stats
           (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
         VALUES ('daily-cache-a', $1, $2, $3::timestamp, 7260, 'extension',
                 CURRENT_TIMESTAMP - INTERVAL '30 days')`,
        [viewer, CH_A, `${dayKey(30)} 00:00:00`]
      );

      const first = await getFollowedChannels(viewer);
      expect(first.find((c) => c.id === CH_A)).toMatchObject({ totalWatchMinutes: 121 });

      // DB 直接改 daily（模擬未清 viewer tag 的寫入）：只清 VIEWER_CHANNELS
      // 時清單重建但加總走快取，仍顯示舊值
      await pg.exec(
        `UPDATE viewer_channel_daily_stats SET "watchSeconds" = 7320 WHERE id = 'daily-cache-a'`
      );
      await cacheManager.invalidateTag(CacheTags.VIEWER_CHANNELS);
      const second = await getFollowedChannels(viewer);
      expect(second.find((c) => c.id === CH_A)).toMatchObject({ totalWatchMinutes: 121 });

      // 清 viewer tag 後加總重算：7320 秒 = 122 分
      await cacheManager.invalidateTag(`viewer:${viewer}`);
      const third = await getFollowedChannels(viewer);
      expect(third.find((c) => c.id === CH_A)).toMatchObject({ totalWatchMinutes: 122 });
      await waitForBackgroundSummarySync(viewer);
    });

    it("匿名化 viewer 重建不寫 summary；無來源時清掉過期 summary 列", async () => {
      const anonymized = "viewer-summary-anonymized";
      await insertViewer(anonymized);
      await pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [anonymized]);
      await insertLifetime(anonymized, CH_A, 60, 5, 1);
      await refreshViewerChannelSummaryForViewer(anonymized);
      expect(await summaryRows(anonymized)).toHaveLength(0);

      const empty = "viewer-summary-empty";
      await insertViewer(empty);
      await insertSummary(empty, CH_A, 5, 5, "CURRENT_TIMESTAMP - INTERVAL '1 day'");
      await refreshViewerChannelSummaryForViewer(empty);
      expect(await summaryRows(empty)).toHaveLength(0);
    });
  });

  describe("清除訊息 clearMessageData（經 controller）", () => {
    const VIEWER = "viewer-clear-pg";
    const CH_A = "channel-clear-a";
    const CH_B = "channel-clear-b";
    const controller = new ViewerPrivacyController();

    function mockRes(): { res: Response; body: () => Record<string, unknown> } {
      let captured: Record<string, unknown> = {};
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      res.json.mockImplementation((payload: Record<string, unknown>) => {
        captured = payload;
        return res;
      });
      return { res: res as unknown as Response, body: () => captured };
    }

    beforeAll(async () => {
      await insertViewer(VIEWER);
      await insertChannel(CH_A, "clearachannel");
      await insertChannel(CH_B, "clearbchannel");
      const messages: Array<[string, string, number]> = [
        ["clear-msg-a1", CH_A, 1],
        ["clear-msg-a2", CH_A, 1],
        ["clear-msg-a3", CH_A, 0],
        ["clear-msg-b1", CH_B, 1],
        ["clear-msg-b2", CH_B, 1],
      ];
      for (const [id, channelId, daysAgo] of messages) {
        await pg.exec(
          `INSERT INTO viewer_channel_messages
             (id, "messageDedupKey", "viewerId", "channelId", "messageText", "messageType", timestamp)
           VALUES ($1, $2, $3, $4, 'secret', 'CHAT', $5::timestamp)`,
          [id, `dedup-${id}`, VIEWER, channelId, `${dayKey(daysAgo)} 10:00:00`]
        );
      }
      for (const channelId of [CH_A, CH_B]) {
        await pg.exec(
          `INSERT INTO viewer_channel_message_daily_aggs
             (id, "viewerId", "channelId", date, "totalMessages", "chatMessages", "updatedAt")
           VALUES ($1, $2, $3, $4::timestamp, 3, 3, CURRENT_TIMESTAMP)`,
          [`agg-clear-${channelId}`, VIEWER, channelId, `${dayKey(1)} 00:00:00`]
        );
      }
      // A 有觀看日（3600 秒/3 則）+ 純聊天日；B 只有純聊天日
      await pg.exec(
        `INSERT INTO viewer_channel_daily_stats
           (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", "emoteCount",
            source, "updatedAt")
         VALUES ('daily-clear-a-watch', $1, $2, $3::timestamp, 3600, 3, 2, 'extension', CURRENT_TIMESTAMP),
                ('daily-clear-a-chat', $1, $2, $4::timestamp, 0, 2, 0, 'chat', CURRENT_TIMESTAMP),
                ('daily-clear-b-chat', $1, $5, $3::timestamp, 0, 2, 0, 'chat', CURRENT_TIMESTAMP)`,
        [VIEWER, CH_A, `${dayKey(1)} 00:00:00`, `${dayKey(0)} 00:00:00`, CH_B]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalSessions",
            "totalMessages", "totalChatMessages", "totalBits", "messagePercentile", "updatedAt")
         VALUES ('lifetime-clear-a', $1, $2, 60, 1, 5, 5, 100, 42.5, CURRENT_TIMESTAMP),
                ('lifetime-clear-b', $1, $3, 0, 0, 2, 2, 0, 10, CURRENT_TIMESTAMP)`,
        [VIEWER, CH_A, CH_B]
      );
      await insertSummary(VIEWER, CH_A, 60, 5);
      await insertSummary(VIEWER, CH_B, 0, 2);
      await pg.exec(
        `INSERT INTO export_jobs (id, "viewerId", status, "downloadPath")
         VALUES ('export-clear', $1, 'completed', NULL)`,
        [VIEWER]
      );
    });

    it("清單一頻道：訊息/聚合刪、衍生統計歸零、觀看時數保留、其他頻道不動", async () => {
      const { res, body } = mockRes();
      await controller.clearChannelMessages(
        {
          user: { twitchUserId: `twitch-${VIEWER}` },
          params: { channelId: CH_A },
        } as unknown as Request,
        res
      );
      expect(body()).toMatchObject({
        success: true,
        deletedCount: { messages: 3, aggregations: 1 },
      });

      expect(await countWhere("viewer_channel_messages", "channelId", CH_A)).toBe(0);
      expect(await countWhere("viewer_channel_messages", "channelId", CH_B)).toBe(2);
      expect(await countWhere("viewer_channel_message_daily_aggs", "channelId", CH_A)).toBe(0);

      const daily = await pg.query<{
        channelId: string;
        watchSeconds: number;
        messageCount: number;
        emoteCount: number;
      }>(
        `SELECT "channelId", "watchSeconds", "messageCount", "emoteCount"
           FROM viewer_channel_daily_stats WHERE "viewerId" = $1 ORDER BY "channelId"`,
        [VIEWER]
      );
      // A 純聊天日刪除、觀看日保留且計數歸零；B 純聊天日未清仍在
      expect(daily).toEqual([
        { channelId: CH_A, watchSeconds: 3600, messageCount: 0, emoteCount: 0 },
        { channelId: CH_B, watchSeconds: 0, messageCount: 2, emoteCount: 0 },
      ]);

      const lifetime = await pg.query<Record<string, number | string>>(
        `SELECT "channelId", "totalWatchTimeMinutes", "totalMessages", "totalBits",
                "messagePercentile"
           FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1 ORDER BY "channelId"`,
        [VIEWER]
      );
      expect(lifetime).toEqual([
        {
          channelId: CH_A,
          totalWatchTimeMinutes: 60,
          totalMessages: 0,
          totalBits: 0,
          messagePercentile: 0,
        },
        {
          channelId: CH_B,
          totalWatchTimeMinutes: 0,
          totalMessages: 2,
          totalBits: 0,
          messagePercentile: 10,
        },
      ]);

      const summaries = await summaryRows(VIEWER);
      expect(summaries.find((r) => r.channelId === CH_A)!.messageCount).toBe(0);
      expect(summaries.find((r) => r.channelId === CH_B)!.messageCount).toBe(2);

      // 清除標記（擋緩衝舊訊息寫回）+ 匯出失效
      const markers = await pg.query<{ channelId: string | null }>(
        `SELECT "channelId" FROM viewer_message_clear_markers WHERE "viewerId" = $1`,
        [VIEWER]
      );
      // 預刪前短 tx（SE）與主 tx（OA）各寫一筆同頻道標記
      expect(markers).toEqual([{ channelId: CH_A }, { channelId: CH_A }]);
      const exportJob = await pg.query<{ status: string }>(
        `SELECT status FROM export_jobs WHERE id = 'export-clear'`
      );
      expect(exportJob[0].status).toBe("expired");
    });

    it("清全部：剩餘訊息刪、純聊天 lifetime 列刪除、全域標記寫入", async () => {
      const { res, body } = mockRes();
      await controller.clearAllMessages(
        { user: { twitchUserId: `twitch-${VIEWER}` } } as unknown as Request,
        res
      );
      expect(body()).toMatchObject({
        success: true,
        deletedCount: { messages: 2, aggregations: 1 },
      });

      expect(await countWhere("viewer_channel_messages", "viewerId", VIEWER)).toBe(0);
      expect(await countWhere("viewer_channel_message_daily_aggs", "viewerId", VIEWER)).toBe(0);
      // B 純聊天 lifetime（watch 0 / sessions 0）刪除；A 觀看列保留
      const lifetime = await pg.query<{ channelId: string }>(
        `SELECT "channelId" FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1`,
        [VIEWER]
      );
      expect(lifetime).toEqual([{ channelId: CH_A }]);
      const markers = await pg.query<{ channelId: string | null }>(
        `SELECT "channelId" FROM viewer_message_clear_markers WHERE "viewerId" = $1`,
        [VIEWER]
      );
      expect(markers).toContainEqual({ channelId: null });
      const summaries = await summaryRows(VIEWER);
      expect(summaries.every((r) => r.messageCount === 0)).toBe(true);
    });
  });

  describe("刪帳匿名化 executeAnonymization", () => {
    const VIEWER = "viewer-delete-pg";
    const STREAMER = "streamer-delete-pg";
    const OWN_CHANNEL = "channel-delete-own";
    const OTHER_STREAMER = "streamer-delete-other";
    const service = new AccountDeletionService();

    beforeAll(async () => {
      await insertViewer(VIEWER);
      await insertViewer("viewer-delete-bystander");
      await pg.exec(
        `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", email, "updatedAt")
         VALUES ($1, $2, 'DelStreamer', 'https://example.com/del.png', 'del@example.com', CURRENT_TIMESTAMP),
                ($3, 'twitch-streamer-delete-other', 'OtherStreamer', NULL, NULL, CURRENT_TIMESTAMP)`,
        [STREAMER, `twitch-${VIEWER}`, OTHER_STREAMER]
      );
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", source, "updatedAt")
         VALUES ($1, 'twitch-channel-delete-own', 'ownchannel', $2, 'platform', CURRENT_TIMESTAMP)`,
        [OWN_CHANNEL, STREAMER]
      );
      // 他人 summary 列存有本頻道 displayName/avatar，刪帳須 scrub
      await pg.exec(
        `INSERT INTO viewer_channel_summary
           ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive", "updatedAt")
         VALUES ('viewer-delete-bystander', $1, 'ownchannel', 'DelStreamer',
                 'https://example.com/del.png', false, CURRENT_TIMESTAMP)`,
        [OWN_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO channel_daily_stats
           (id, "channelId", date, "subsTotal", "subsDelta", "updatedAt")
         VALUES ('cds-delete', $1, $2::timestamp, 100, 5, CURRENT_TIMESTAMP)`,
        [OWN_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      // viewer 側資料
      await pg.exec(
        `INSERT INTO viewer_channel_messages
           (id, "messageDedupKey", "viewerId", "channelId", "messageText", "messageType", timestamp)
         VALUES ('delete-msg-1', 'dedup-delete-msg-1', $1, $2, 'secret', 'CHAT', CURRENT_TIMESTAMP),
                ('delete-msg-2', 'dedup-delete-msg-2', $1, $2, 'secret2', 'CHAT', CURRENT_TIMESTAMP)`,
        [VIEWER, OWN_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_message_daily_aggs
           (id, "viewerId", "channelId", date, "totalMessages", "updatedAt")
         VALUES ('agg-delete', $1, $2, $3::timestamp, 2, CURRENT_TIMESTAMP)`,
        [VIEWER, OWN_CHANNEL, `${dayKey(0)} 00:00:00`]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_daily_stats
           (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
         VALUES ('daily-delete', $1, $2, $3::timestamp, 3600, 'extension', CURRENT_TIMESTAMP)`,
        [VIEWER, OWN_CHANNEL, `${dayKey(0)} 00:00:00`]
      );
      await insertLifetime(VIEWER, OWN_CHANNEL, 60, 2, 0);
      await insertSummary(VIEWER, OWN_CHANNEL, 60, 2);
      await pg.exec(
        `INSERT INTO user_follows (id, "userId", "userType", "channelId")
         VALUES ('follow-delete', $1, 'viewer', $2)`,
        [VIEWER, OWN_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO extension_heartbeat_dedups
           (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp", "durationSeconds")
         VALUES ('dedup-delete', 'hb-delete', $1, $2, CURRENT_TIMESTAMP, 30)`,
        [VIEWER, OWN_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO viewer_dashboard_layouts (id, "viewerId", "channelId", layout, "updatedAt")
         VALUES ('layout-delete', $1, $2, '{}', CURRENT_TIMESTAMP)`,
        [VIEWER, OWN_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO viewer_privacy_consents (id, "viewerId", "updatedAt")
         VALUES ('consent-delete', $1, CURRENT_TIMESTAMP)`,
        [VIEWER]
      );
      await pg.exec(
        `INSERT INTO export_jobs (id, "viewerId", status, "downloadPath")
         VALUES ('export-delete', $1, 'completed', NULL)`,
        [VIEWER]
      );
      await pg.exec(
        `INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt")
         VALUES ('marker-delete', $1, NULL, CURRENT_TIMESTAMP)`,
        [VIEWER]
      );
      await pg.exec(
        `INSERT INTO privacy_audit_logs (id, "viewerId", action, details, "ipAddress", "userAgent")
         VALUES ('audit-delete-old', $1, 'consent_updated', '{}', '203.0.113.1', 'TestAgent')`,
        [VIEWER]
      );
      // token 列同時帶 viewerId/streamerId；值非合法密文，撤銷路徑解密失敗被吞、不打網路
      await pg.exec(
        `INSERT INTO twitch_tokens
           (id, "ownerType", "viewerId", "streamerId", "accessToken", "refreshToken", "updatedAt")
         VALUES ('token-delete', 'streamer', $1, $2, 'garbage', 'garbage2', CURRENT_TIMESTAMP)`,
        [VIEWER, STREAMER]
      );
      // streamer 側資料
      await pg.exec(
        `INSERT INTO streamer_setting_templates (id, "streamerId", "templateName", "updatedAt")
         VALUES ('template-delete', $1, 'tpl', CURRENT_TIMESTAMP)`,
        [STREAMER]
      );
      await pg.exec(
        `INSERT INTO subscription_snapshots (id, "streamerId", "snapshotDate", "totalSubscribers")
         VALUES ('snapshot-delete', $1, CURRENT_TIMESTAMP, 100)`,
        [STREAMER]
      );
      await pg.exec(
        `INSERT INTO videos
           (id, "twitchVideoId", "streamerId", title, url, "viewCount", duration, type,
            "createdAt", "publishedAt")
         VALUES ('video-delete', 'twitch-video-delete', $1, 'v', 'https://example.com/v', 1,
                 '1h', 'archive', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [STREAMER]
      );
      await pg.exec(
        `INSERT INTO clips
           (id, "twitchClipId", "streamerId", "creatorId", "creatorName", title, url, "embedUrl",
            "viewCount", duration, "createdAt")
         VALUES ('clip-delete-own', 'twitch-clip-delete-own', $1, NULL, NULL, 'c',
                 'https://example.com/c', 'https://example.com/e', 1, 30, CURRENT_TIMESTAMP),
                ('clip-delete-created', 'twitch-clip-delete-created', $2, $3, 'DelViewer', 'c2',
                 'https://example.com/c2', 'https://example.com/e2', 1, 30, CURRENT_TIMESTAMP)`,
        [STREAMER, OTHER_STREAMER, `twitch-${VIEWER}`]
      );
      await pg.exec(
        `INSERT INTO cheer_events
           (id, "streamerId", "twitchUserId", "userName", bits, message, "cheeredAt")
         VALUES ('cheer-delete-own', $1, 'someone', 'Someone', 100, 'hi', CURRENT_TIMESTAMP),
                ('cheer-delete-viewer', $2, $3, 'DelViewer', 500, 'secret', CURRENT_TIMESTAMP)`,
        [STREAMER, OTHER_STREAMER, `twitch-${VIEWER}`]
      );
      await pg.exec(
        `INSERT INTO cheer_daily_agg ("streamerId", date, "totalBits", "eventCount", "updatedAt")
         VALUES ($1, $2, 100, 1, CURRENT_TIMESTAMP)`,
        [STREAMER, dayKey(0)]
      );
      await pg.exec(
        `INSERT INTO deletion_requests (id, "viewerId", "executionScheduledAt", status)
         VALUES ('deletion-delete', $1, CURRENT_TIMESTAMP - INTERVAL '1 day', 'pending')`,
        [VIEWER]
      );
    });

    it("到期請求：viewer/streamer 匿名化、衍生資料全刪、他人 cheer 匿名保留 bits", async () => {
      const result = await service.executeAnonymization(VIEWER);
      expect(result.success).toBe(true);
      expect(result.deletedCounts).toMatchObject({
        messages: 2,
        tokens: 1,
        dailyStats: 1,
        lifetimeStats: 1,
        summaries: 1,
        messageAggs: 1,
        follows: 1,
        heartbeatDedups: 1,
        exportJobs: 1,
        streamerAnonymized: true,
        videos: 1,
        clips: 1,
        cheerEvents: 1,
        cheerDailyAggs: 1,
        anonymizedCheers: 1,
      });

      const viewer = await pg.query<Record<string, unknown>>(
        `SELECT "twitchUserId", "displayName", "isAnonymized", "consentedAt", "tokenVersion"
           FROM viewers WHERE id = $1`,
        [VIEWER]
      );
      expect(String(viewer[0].twitchUserId)).toMatch(/^DELETED_USER_/);
      expect(viewer[0]).toMatchObject({
        displayName: "已刪除用戶",
        isAnonymized: true,
        consentedAt: null,
        tokenVersion: 1,
      });

      const streamer = await pg.query<Record<string, unknown>>(
        `SELECT "twitchUserId", "displayName", email FROM streamers WHERE id = $1`,
        [STREAMER]
      );
      expect(String(streamer[0].twitchUserId)).toMatch(/^DELETED_USER_/);
      expect(streamer[0]).toMatchObject({ displayName: "已刪除用戶", email: null });

      const channel = await pg.query<Record<string, unknown>>(
        `SELECT "streamerId", source FROM channels WHERE id = $1`,
        [OWN_CHANNEL]
      );
      expect(channel[0]).toEqual({ streamerId: null, source: "external" });
      const subs = await pg.query<{ subsTotal: number | null }>(
        `SELECT "subsTotal" FROM channel_daily_stats WHERE "channelId" = $1`,
        [OWN_CHANNEL]
      );
      expect(subs[0].subsTotal).toBeNull();
      const bystander = await summaryRows("viewer-delete-bystander");
      expect(bystander[0]).toMatchObject({ displayName: "ownchannel" });
      const bystanderAvatar = await pg.query<{ avatarUrl: string }>(
        `SELECT "avatarUrl" FROM viewer_channel_summary
          WHERE "viewerId" = 'viewer-delete-bystander' AND "channelId" = $1`,
        [OWN_CHANNEL]
      );
      expect(bystanderAvatar[0].avatarUrl).toBe("");

      for (const table of [
        "viewer_channel_messages",
        "viewer_channel_message_daily_aggs",
        "viewer_channel_daily_stats",
        "viewer_channel_lifetime_stats",
        "viewer_channel_summary",
        "extension_heartbeat_dedups",
        "viewer_dashboard_layouts",
        "viewer_privacy_consents",
        "export_jobs",
        "viewer_message_clear_markers",
        "twitch_tokens",
      ]) {
        expect(await countWhere(table, "viewerId", VIEWER)).toBe(0);
      }
      expect(await countWhere("user_follows", "userId", VIEWER)).toBe(0);
      for (const table of [
        "streamer_setting_templates",
        "subscription_snapshots",
        "videos",
        "cheer_daily_agg",
      ]) {
        expect(await countWhere(table, "streamerId", STREAMER)).toBe(0);
      }
      expect(await countWhere("clips", "streamerId", STREAMER)).toBe(0);
      expect(await countWhere("cheer_events", "streamerId", STREAMER)).toBe(0);

      // 本人在他人頻道的 cheer/clip：身分清除、bits 保留
      const cheer = await pg.query<Record<string, unknown>>(
        `SELECT "twitchUserId", "userName", message, bits, "isAnonymous"
           FROM cheer_events WHERE id = 'cheer-delete-viewer'`
      );
      expect(cheer[0]).toEqual({
        twitchUserId: null,
        userName: null,
        message: null,
        bits: 500,
        isAnonymous: true,
      });
      const clip = await pg.query<Record<string, unknown>>(
        `SELECT "creatorId", "creatorName" FROM clips WHERE id = 'clip-delete-created'`
      );
      expect(clip[0]).toEqual({ creatorId: null, creatorName: null });

      const request = await pg.query<{ status: string }>(
        `SELECT status FROM deletion_requests WHERE "viewerId" = $1`,
        [VIEWER]
      );
      expect(request[0].status).toBe("executed");
      const audits = await pg.query<{ action: string; ipAddress: string | null }>(
        `SELECT action, "ipAddress" FROM privacy_audit_logs WHERE "viewerId" = $1 ORDER BY action`,
        [VIEWER]
      );
      expect(audits).toEqual([
        { action: "account_deleted", ipAddress: null },
        { action: "consent_updated", ipAddress: null },
      ]);
    });

    it("重跑已匿名化回失敗；未到期請求不執行、資料保留", async () => {
      const again = await service.executeAnonymization(VIEWER);
      expect(again.success).toBe(false);

      const notDue = "viewer-delete-not-due";
      await insertViewer(notDue);
      await pg.exec(
        `INSERT INTO deletion_requests (id, "viewerId", "executionScheduledAt", status)
         VALUES ('deletion-not-due', $1, CURRENT_TIMESTAMP + INTERVAL '1 day', 'pending')`,
        [notDue]
      );
      const result = await service.executeAnonymization(notDue);
      expect(result.success).toBe(false);
      const viewer = await pg.query<{ isAnonymized: boolean }>(
        `SELECT "isAnonymized" FROM viewers WHERE id = $1`,
        [notDue]
      );
      expect(viewer[0].isAnonymized).toBe(false);
    });
  });

  describe("刪帳與 flush 雙連線互斥（M6 invariant）", () => {
    async function rawClient(): Promise<Client> {
      const client = new Client({ connectionString: TEST_POSTGRES_URL });
      await client.connect();
      await client.query(`SET search_path TO "${pg.schema}"; SET TimeZone TO 'UTC'`);
      return client;
    }

    function settleWithin(promise: Promise<unknown>, ms: number): Promise<string> {
      return Promise.race([
        promise.then(
          () => "settled",
          () => "settled"
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("pending"), ms)),
      ]);
    }

    it("刪除 tx 先鎖 viewer 列時 flush 等待，commit 後讀到匿名化而跳過寫入", async () => {
      const viewer = "viewer-mutex-flush";
      const channel = "channel-mutex";
      await insertViewer(viewer);
      await insertChannel(channel, "mutexchannel");

      const conn1 = await rawClient();
      const conn2 = await rawClient();
      try {
        const pid1 = (await conn1.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const pid2 = (await conn2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        if (pid1 === pid2) {
          // PGlite 單一底層連線：鎖互斥驗不到（CI postgres:17 會跑完整斷言）
          console.warn("雙連線互斥測試：單一 backend（PGlite），跳過鎖斷言");
          return;
        }

        // 模擬刪帳 tx 第一條語句：UPDATE viewers（匿名化）後持有列鎖不 commit
        await conn1.query("BEGIN");
        await conn1.query(
          `UPDATE viewers SET "isAnonymized" = true, "consentedAt" = NULL,
                  "twitchUserId" = 'DELETED_USER_mutex' WHERE id = $1`,
          [viewer]
        );

        const repo = new ViewerMessageRepository();
        await repo.saveMessage("mutexchannel", {
          twitchUserId: `twitch-${viewer}`,
          displayName: "Mutex",
          messageText: "hello",
          messageType: "CHAT",
          timestamp: new Date(),
          badges: null,
          emotes: null,
          bits: 0,
          twitchMessageId: "mutex-msg-1",
        });
        const flushPromise = repo.flushPendingMessages();
        expect(await settleWithin(flushPromise, 800)).toBe("pending");

        await conn1.query("COMMIT");
        await flushPromise;

        // flush 等到刪除 commit 後資格檢查讀到 isAnonymized=true，整批跳過
        expect(await countWhere("viewer_channel_messages", "viewerId", viewer)).toBe(0);
        expect(await countWhere("viewer_channel_lifetime_stats", "viewerId", viewer)).toBe(0);
        expect(await countWhere("viewer_channel_message_daily_aggs", "viewerId", viewer)).toBe(0);
      } finally {
        await conn1.query("ROLLBACK").catch(() => undefined);
        await conn1.end();
        await conn2.end();
      }
    });

    it("flush 側 FOR SHARE 先持有時刪帳等待，釋放後完成匿名化", async () => {
      const viewer = "viewer-mutex-delete";
      await insertViewer(viewer);
      await pg.exec(
        `INSERT INTO deletion_requests (id, "viewerId", "executionScheduledAt", status)
         VALUES ('deletion-mutex', $1, CURRENT_TIMESTAMP - INTERVAL '1 day', 'pending')`,
        [viewer]
      );

      const conn1 = await rawClient();
      const conn2 = await rawClient();
      try {
        const pid1 = (await conn1.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const pid2 = (await conn2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        if (pid1 === pid2) {
          console.warn("雙連線互斥測試：單一 backend（PGlite），跳過鎖斷言");
          return;
        }

        // 模擬 flush tx 的資格 FOR SHARE
        await conn1.query("BEGIN");
        await conn1.query(`SELECT id FROM viewers WHERE id = $1 FOR SHARE`, [viewer]);

        const service = new AccountDeletionService();
        const deletePromise = service.executeAnonymization(viewer);
        expect(await settleWithin(deletePromise, 800)).toBe("pending");

        await conn1.query("COMMIT");
        const result = await deletePromise;
        expect(result.success).toBe(true);
        const row = await pg.query<{ isAnonymized: boolean }>(
          `SELECT "isAnonymized" FROM viewers WHERE id = $1`,
          [viewer]
        );
        expect(row[0].isAnonymized).toBe(true);
      } finally {
        await conn1.query("ROLLBACK").catch(() => undefined);
        await conn1.end();
        await conn2.end();
      }
    });
  });
});
