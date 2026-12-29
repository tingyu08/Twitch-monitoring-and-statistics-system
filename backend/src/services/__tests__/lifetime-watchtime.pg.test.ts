/**
 * 終身統計重算 + 觀看時數下修同步的真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，aggregateStats 的 activity/streak CTE、
 * preventDecreases 的 CASE GREATEST、完整重算的 first/lastWatchedAt 保留
 * 邏輯、updatePercentileRankings 的 PERCENT_RANK，以及 watch-time 下修時
 * 同步 lifetime/summary 的 UPDATE 都驗不到語意。這支在 TEST_POSTGRES_URL
 * 有設定時才執行（CI 已設 postgres:17 service），在獨立 schema 重放
 * migrations 建表，走公開入口 aggregateStats / updatePercentileRankings /
 * updateViewerWatchTime。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("lifetime_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { LifetimeStatsAggregatorService } from "../lifetime-stats-aggregator.service";
import { updateViewerWatchTime } from "../watch-time.service";

const pg = createPgTestDb("lifetime_pg");

const VIEWER_ID = "viewer-lifetime-pg";
const CHANNEL_ID = "channel-lifetime-pg";

// 以今天 UTC 午夜往回推，activeDays/streak 視窗與執行時刻無關
function dayOffset(daysAgo: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
}
function dayKey(daysAgo: number): string {
  return dayOffset(daysAgo).toISOString().slice(0, 10);
}
function at(daysAgo: number, hour: number, minute = 0): string {
  const d = dayOffset(daysAgo);
  d.setUTCHours(hour, minute, 0, 0);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

async function insertViewer(id: string, overrides = ""): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP - interval '30 days', 2, CURRENT_TIMESTAMP) ${overrides}`,
    [id, `twitch-${id}`, id]
  );
}

async function insertDaily(
  viewerId: string,
  channelId: string,
  daysAgo: number,
  watchSeconds: number,
  messageCount = 0,
  source = "message"
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", source, "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, CURRENT_TIMESTAMP)`,
    [
      `daily-${viewerId}-${channelId}-${daysAgo}`,
      viewerId,
      channelId,
      `${dayKey(daysAgo)} 00:00:00`,
      watchSeconds,
      messageCount,
      source,
    ]
  );
}

interface LifetimeRow {
  totalWatchTimeMinutes: number;
  totalSessions: number;
  avgSessionMinutes: number;
  firstWatchedAt: Date | null;
  lastWatchedAt: Date | null;
  totalMessages: number;
  totalChatMessages: number;
  totalSubscriptions: number;
  totalCheers: number;
  totalBits: number;
  trackingStartedAt: Date;
  trackingDays: number;
  longestStreakDays: number;
  currentStreakDays: number;
  activeDaysLast30: number;
  activeDaysLast90: number;
  mostActiveMonth: string | null;
  mostActiveMonthCount: number;
}

async function lifetimeRow(viewerId: string, channelId: string): Promise<LifetimeRow | null> {
  const rows = await pg.query<LifetimeRow>(
    `SELECT "totalWatchTimeMinutes", "totalSessions", "avgSessionMinutes",
            "firstWatchedAt", "lastWatchedAt", "totalMessages", "totalChatMessages",
            "totalSubscriptions", "totalCheers", "totalBits", "trackingStartedAt",
            "trackingDays", "longestStreakDays", "currentStreakDays",
            "activeDaysLast30", "activeDaysLast90", "mostActiveMonth", "mostActiveMonthCount"
       FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  return rows[0] ?? null;
}

function datePart(value: Date | null): string | null {
  return value ? new Date(value).toISOString().slice(0, 19) : null;
}

// 活躍日 d0/d1/d2/d4/d40 的 mostActiveMonth：依種子日期獨立算（含同數取較晚月份）
function expectedMostActiveMonth(): { month: string; count: number } {
  const counts = new Map<string, number>();
  for (const daysAgo of [0, 1, 2, 4, 40]) {
    const month = dayKey(daysAgo).slice(0, 7);
    counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  const [month, count] = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || b[0].localeCompare(a[0])
  )[0]!;
  return { month, count };
}

describePg("終身統計與觀看時數（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  describe("終身統計重算", () => {
    const aggregator = new LifetimeStatsAggregatorService();

    beforeAll(async () => {
      await insertViewer(VIEWER_ID);
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-channel-lifetime-pg', 'lifetimepgchannel', CURRENT_TIMESTAMP)`,
        [CHANNEL_ID]
      );
      // 觀看日：d2 60 分、d1 30 分、d4 10 分、d40 20 分 = 120 分 / 4 場
      await insertDaily(VIEWER_ID, CHANNEL_ID, 2, 3600, 5);
      await insertDaily(VIEWER_ID, CHANNEL_ID, 1, 1800);
      await insertDaily(VIEWER_ID, CHANNEL_ID, 4, 600);
      await insertDaily(VIEWER_ID, CHANNEL_ID, 40, 1200);
      // 純聊天日 d0（watchSeconds=0）：不算 session/first/last，但算活躍日
      await insertDaily(VIEWER_ID, CHANNEL_ID, 0, 0, 3, "chat");
      // 訊息聚合：total 18 / chat 16 / subs 1 / cheers 1 / bits 150
      const aggs: Array<[number, number, number, number, number, number]> = [
        // daysAgo, total, chat, subs, cheers, bits
        [2, 10, 8, 1, 1, 100],
        [0, 3, 3, 0, 0, 0],
        [40, 5, 5, 0, 0, 50],
      ];
      for (const [daysAgo, total, chat, subs, cheers, bits] of aggs) {
        await pg.exec(
          `INSERT INTO viewer_channel_message_daily_aggs
           (id, "viewerId", "channelId", date, "totalMessages", "chatMessages",
            subscriptions, cheers, "totalBits", "updatedAt")
         VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)`,
          [
            `agg-${daysAgo}`,
            VIEWER_ID,
            CHANNEL_ID,
            `${dayKey(daysAgo)} 00:00:00`,
            total,
            chat,
            subs,
            cheers,
            bits,
          ]
        );
      }
    });

    it("aggregateStats 首次建立：觀看/訊息/活躍日/streak 全部由來源表算出", async () => {
      await aggregator.aggregateStats(VIEWER_ID, CHANNEL_ID);

      const row = await lifetimeRow(VIEWER_ID, CHANNEL_ID);
      expect(row).not.toBeNull();
      const { month, count } = expectedMostActiveMonth();
      expect(row).toMatchObject({
        totalWatchTimeMinutes: 120,
        totalSessions: 4,
        avgSessionMinutes: 30,
        totalMessages: 18,
        totalChatMessages: 16,
        totalSubscriptions: 1,
        totalCheers: 1,
        totalBits: 150,
        trackingDays: 5,
        longestStreakDays: 3,
        currentStreakDays: 3,
        activeDaysLast30: 4,
        activeDaysLast90: 5,
        mostActiveMonth: month,
        mostActiveMonthCount: count,
      });
      // 純聊天日 d0 不進 first/last；first 為 d40、last 為 d1（皆 UTC 午夜）
      expect(datePart(row!.firstWatchedAt)).toBe(`${dayKey(40)}T00:00:00`);
      expect(datePart(row!.lastWatchedAt)).toBe(`${dayKey(1)}T00:00:00`);
      expect(datePart(row!.trackingStartedAt)).toBe(`${dayKey(40)}T00:00:00`);
    });

    it("preventDecreases：既有偏高總量不下降，活躍欄位照樣覆寫", async () => {
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
          SET "totalWatchTimeMinutes" = 999, "totalSessions" = 99,
              "totalMessages" = 999, "totalBits" = 999, "trackingDays" = 77,
              "firstWatchedAt" = $3::timestamp, "lastWatchedAt" = $4::timestamp
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER_ID, CHANNEL_ID, at(50, 6), at(1, 12)]
      );

      await aggregator.aggregateStats(VIEWER_ID, CHANNEL_ID);

      const row = await lifetimeRow(VIEWER_ID, CHANNEL_ID);
      expect(row).toMatchObject({
        totalWatchTimeMinutes: 999,
        totalSessions: 99,
        totalMessages: 999,
        totalBits: 999,
        trackingDays: 5,
      });
      // 既有 first 較早、last 較晚，preventDecreases 兩者都保留
      expect(datePart(row!.firstWatchedAt)).toBe(at(50, 6).replace(" ", "T"));
      expect(datePart(row!.lastWatchedAt)).toBe(at(1, 12).replace(" ", "T"));
    });

    it("完整重算：總量允許下降，同日精確 first/last 保留、異日改回午夜", async () => {
      // first 落在重算日 d40 當天、last 落在 d1 當天：精確值保留
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
          SET "firstWatchedAt" = $3::timestamp, "lastWatchedAt" = $4::timestamp
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER_ID, CHANNEL_ID, at(40, 6, 30), at(1, 12, 15)]
      );
      await aggregator.aggregateStats(VIEWER_ID, CHANNEL_ID, { preventDecreases: false });

      let row = await lifetimeRow(VIEWER_ID, CHANNEL_ID);
      expect(row).toMatchObject({
        totalWatchTimeMinutes: 120,
        totalSessions: 4,
        totalMessages: 18,
        totalBits: 150,
      });
      expect(datePart(row!.firstWatchedAt)).toBe(at(40, 6, 30).replace(" ", "T"));
      expect(datePart(row!.lastWatchedAt)).toBe(at(1, 12, 15).replace(" ", "T"));

      // first 早於重算日、last 晚於重算日（純聊天日 d0）：完整重算改回來源日期
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
          SET "firstWatchedAt" = $3::timestamp, "lastWatchedAt" = $4::timestamp
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER_ID, CHANNEL_ID, at(50, 6), at(0, 12)]
      );
      await aggregator.aggregateStats(VIEWER_ID, CHANNEL_ID, { preventDecreases: false });

      row = await lifetimeRow(VIEWER_ID, CHANNEL_ID);
      expect(datePart(row!.firstWatchedAt)).toBe(`${dayKey(40)}T00:00:00`);
      expect(datePart(row!.lastWatchedAt)).toBe(`${dayKey(1)}T00:00:00`);
    });

    it("不合格 viewer（已匿名化）不寫 lifetime 列", async () => {
      // lockViewerEligible 只看 isAnonymized（衍生重算語意，不含暫停/同意條件）
      const pausedId = "viewer-lifetime-anonymized";
      await insertViewer(pausedId);
      await pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [pausedId]);
      await insertDaily(pausedId, CHANNEL_ID, 1, 3600);

      await aggregator.aggregateStats(pausedId, CHANNEL_ID, { preventDecreases: false });

      expect(await lifetimeRow(pausedId, CHANNEL_ID)).toBeNull();
    });

    it("aggregateStatsBatch：多頻道分組計算與逐配對一致，無資料頻道補零列", async () => {
      const viewerId = "viewer-lifetime-batch";
      await insertViewer(viewerId);
      const channelA = "channel-batch-a";
      const channelB = "channel-batch-b";
      const channelEmpty = "channel-batch-empty";
      for (const [id, name] of [
        [channelA, "batcha"],
        [channelB, "batchb"],
        [channelEmpty, "batchempty"],
      ] as const) {
        await pg.exec(
          `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
          [id, `twitch-${id}`, name]
        );
      }
      // A：連續 3 天觀看；B：隔天觀看 + 純聊天日，streak/活躍日與 A 不同
      await insertDaily(viewerId, channelA, 2, 3600);
      await insertDaily(viewerId, channelA, 1, 3600);
      await insertDaily(viewerId, channelA, 0, 1800);
      await insertDaily(viewerId, channelB, 5, 7200);
      await insertDaily(viewerId, channelB, 3, 0, 2, "chat");
      await pg.exec(
        `INSERT INTO viewer_channel_message_daily_aggs
           (id, "viewerId", "channelId", date, "totalMessages", "chatMessages",
            subscriptions, cheers, "totalBits", "updatedAt")
         VALUES ($1, $2, $3, $4::timestamp, 7, 6, 0, 1, 50, CURRENT_TIMESTAMP)`,
        [`agg-batch-b`, viewerId, channelB, `${dayKey(3)} 00:00:00`]
      );

      const result = await aggregator.aggregateStatsBatch(
        viewerId,
        [channelB, channelEmpty, channelA],
        { preventDecreases: false }
      );
      expect(result.failed).toEqual([]);
      expect(result.succeeded).toEqual([channelA, channelB, channelEmpty].sort());

      const batchRows = {
        a: await lifetimeRow(viewerId, channelA),
        b: await lifetimeRow(viewerId, channelB),
        empty: await lifetimeRow(viewerId, channelEmpty),
      };
      expect(batchRows.a).toMatchObject({
        totalWatchTimeMinutes: 150,
        totalSessions: 3,
        trackingDays: 3,
        longestStreakDays: 3,
        currentStreakDays: 3,
      });
      expect(batchRows.b).toMatchObject({
        totalWatchTimeMinutes: 120,
        totalSessions: 1,
        totalMessages: 7,
        totalBits: 50,
        trackingDays: 2,
        longestStreakDays: 1,
        currentStreakDays: 0,
      });
      // 無來源列的配對也要寫零列，stale 偵測才不會每天重選
      expect(batchRows.empty).toMatchObject({
        totalWatchTimeMinutes: 0,
        totalSessions: 0,
        trackingDays: 0,
        mostActiveMonth: null,
      });

      // 刪掉批次結果逐配對重算，逐欄應與批次一致
      await pg.exec(`DELETE FROM viewer_channel_lifetime_stats WHERE "viewerId" = $1`, [viewerId]);
      for (const channelId of [channelA, channelB, channelEmpty]) {
        await aggregator.aggregateStats(viewerId, channelId, { preventDecreases: false });
      }
      const singleRows = {
        a: await lifetimeRow(viewerId, channelA),
        b: await lifetimeRow(viewerId, channelB),
        empty: await lifetimeRow(viewerId, channelEmpty),
      };
      // trackingStartedAt 無資料時為執行當下，兩次執行可能差毫秒，只比日期
      for (const key of ["a", "b", "empty"] as const) {
        const { trackingStartedAt: batchStart, ...batchRest } = batchRows[key]!;
        const { trackingStartedAt: singleStart, ...singleRest } = singleRows[key]!;
        expect(singleRest).toEqual(batchRest);
        expect(datePart(singleStart)?.slice(0, 10)).toBe(datePart(batchStart)?.slice(0, 10));
      }
    });

    it("updatePercentileRankings：PERCENT_RANK 同分同名次，只寫有變的列", async () => {
      // 主 viewer 現為 watch 120 / messages 18；再加 60/10、120/18（同分）、240/30
      const others: Array<[string, number, number]> = [
        ["viewer-pct-low", 60, 10],
        ["viewer-pct-tie", 120, 18],
        ["viewer-pct-high", 240, 30],
      ];
      for (const [id, watch, messages] of others) {
        await insertViewer(id);
        await pg.exec(
          `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
          [`lifetime-${id}`, id, CHANNEL_ID, watch, messages]
        );
      }
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats SET "updatedAt" = CURRENT_TIMESTAMP
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [VIEWER_ID, CHANNEL_ID]
      );

      await aggregator.updatePercentileRankings(CHANNEL_ID);

      const rows = await pg.query<{
        viewerId: string;
        watchTimePercentile: number;
        messagePercentile: number;
      }>(
        `SELECT "viewerId", "watchTimePercentile", "messagePercentile"
         FROM viewer_channel_lifetime_stats WHERE "channelId" = $1`,
        [CHANNEL_ID]
      );
      const byViewer = new Map(rows.map((r) => [r.viewerId, r]));
      expect(byViewer.get("viewer-pct-low")!.watchTimePercentile).toBeCloseTo(0);
      expect(byViewer.get(VIEWER_ID)!.watchTimePercentile).toBeCloseTo(100 / 3);
      expect(byViewer.get("viewer-pct-tie")!.watchTimePercentile).toBeCloseTo(100 / 3);
      expect(byViewer.get("viewer-pct-high")!.watchTimePercentile).toBeCloseTo(100);
      expect(byViewer.get(VIEWER_ID)!.messagePercentile).toBeCloseTo(100 / 3);
      expect(byViewer.get("viewer-pct-high")!.messagePercentile).toBeCloseTo(100);

      // 視窗閘門已刪除——全部列 updatedAt 都在 2 天前、手改 low
      // 為 9999 後呼叫照樣重算（全量跑超過視窗時早期頻道不再被靜默
      // 略過）：low 變最高 100，high 240 退到 2/3。
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
          SET "updatedAt" = CURRENT_TIMESTAMP - INTERVAL '2 days',
              "totalWatchTimeMinutes" = 9999
        WHERE "viewerId" = 'viewer-pct-low' AND "channelId" = $1`,
        [CHANNEL_ID]
      );
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats
          SET "updatedAt" = CURRENT_TIMESTAMP - INTERVAL '2 days'
        WHERE "channelId" = $1 AND "viewerId" <> 'viewer-pct-low'`,
        [CHANNEL_ID]
      );
      await aggregator.updatePercentileRankings(CHANNEL_ID);
      const recomputed = await pg.query<{ viewerId: string; watchTimePercentile: number }>(
        `SELECT "viewerId", "watchTimePercentile" FROM viewer_channel_lifetime_stats
        WHERE "channelId" = $1`,
        [CHANNEL_ID]
      );
      const recomputedByViewer = new Map(recomputed.map((r) => [r.viewerId, r]));
      expect(recomputedByViewer.get("viewer-pct-low")!.watchTimePercentile).toBeCloseTo(100);
      expect(recomputedByViewer.get("viewer-pct-high")!.watchTimePercentile).toBeCloseTo(200 / 3);

      // 刪帳競態：母體少一列、其餘列 updatedAt 沒動也要重算
      // （刪 tie 後 high 240 在 120/240/9999 中為 50）。
      await pg.exec(
        `DELETE FROM viewer_channel_lifetime_stats
        WHERE "viewerId" = 'viewer-pct-tie' AND "channelId" = $1`,
        [CHANNEL_ID]
      );
      await aggregator.updatePercentileRankings(CHANNEL_ID);
      const afterDelete = await pg.query<{ watchTimePercentile: number }>(
        `SELECT "watchTimePercentile" FROM viewer_channel_lifetime_stats
        WHERE "viewerId" = 'viewer-pct-high' AND "channelId" = $1`,
        [CHANNEL_ID]
      );
      expect(afterDelete[0]!.watchTimePercentile).toBeCloseTo(50);
    });

    it("母體不足兩人百分位留空值，挑選查詢三個方向都收斂", async () => {
      const singleChannel = "channel-rank-single";
      const optoutChannel = "channel-rank-optout";
      for (const [channelId, name] of [
        [singleChannel, "ranksingle"],
        [optoutChannel, "rankoptout"],
      ] as const) {
        await pg.exec(
          `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
          [channelId, `twitch-${channelId}`, name]
        );
      }
      const insertStat = async (
        viewerId: string,
        channelId: string,
        watch: number,
        messages: number,
        percentile: number | null
      ): Promise<void> => {
        await insertViewer(viewerId);
        await pg.exec(
          `INSERT INTO viewer_channel_lifetime_stats
             (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages",
              "watchTimePercentile", "messagePercentile", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $6, CURRENT_TIMESTAMP)`,
          [`lifetime-${viewerId}-${channelId}`, viewerId, channelId, watch, messages, percentile]
        );
      };
      const percentilesOf = async (
        channelId: string
      ): Promise<Map<string, { watch: number | null; message: number | null }>> => {
        const rows = await pg.query<{
          viewerId: string;
          watchTimePercentile: number | null;
          messagePercentile: number | null;
        }>(
          `SELECT "viewerId", "watchTimePercentile", "messagePercentile"
             FROM viewer_channel_lifetime_stats WHERE "channelId" = $1`,
          [channelId]
        );
        return new Map(
          rows.map((r) => [
            r.viewerId,
            { watch: r.watchTimePercentile, message: r.messagePercentile },
          ])
        );
      };

      // 單人母體預存零值是舊假排名：挑選查詢要挑出，重算後變空值且不再挑出
      await insertStat("viewer-rank-solo", singleChannel, 60, 0, 0);
      expect(await aggregator.findRankingInconsistentChannelIds()).toContain(singleChannel);
      await aggregator.updatePercentileRankings(singleChannel);
      expect((await percentilesOf(singleChannel)).get("viewer-rank-solo")).toEqual({
        watch: null,
        message: null,
      });
      expect(await aggregator.findRankingInconsistentChannelIds()).not.toContain(singleChannel);

      // 兩人中一人關閉排名：母體只剩一人，兩列都留空值
      await insertStat("viewer-rank-open", optoutChannel, 60, 5, 0);
      await insertStat("viewer-rank-closed", optoutChannel, 120, 10, 100);
      await pg.exec(
        `INSERT INTO viewer_privacy_consents (id, "viewerId", "collectRankings", "updatedAt")
         VALUES ('consent-rank-closed', 'viewer-rank-closed', false, CURRENT_TIMESTAMP)`
      );
      expect(await aggregator.findRankingInconsistentChannelIds()).toContain(optoutChannel);
      await aggregator.updatePercentileRankings(optoutChannel);
      const optoutRows = await percentilesOf(optoutChannel);
      expect(optoutRows.get("viewer-rank-open")).toEqual({ watch: null, message: null });
      expect(optoutRows.get("viewer-rank-closed")).toEqual({ watch: null, message: null });
      expect(await aggregator.findRankingInconsistentChannelIds()).not.toContain(optoutChannel);

      // 單人頻道長成兩人：空值要被挑出重算，低者零、高者一百
      await insertStat("viewer-rank-second", singleChannel, 120, 10, null);
      expect(await aggregator.findRankingInconsistentChannelIds()).toContain(singleChannel);
      await aggregator.updatePercentileRankings(singleChannel);
      const pairRows = await percentilesOf(singleChannel);
      expect(pairRows.get("viewer-rank-solo")!.watch).toBeCloseTo(0);
      expect(pairRows.get("viewer-rank-solo")!.message).toBeCloseTo(0);
      expect(pairRows.get("viewer-rank-second")!.watch).toBeCloseTo(100);
      expect(pairRows.get("viewer-rank-second")!.message).toBeCloseTo(100);
      expect(await aggregator.findRankingInconsistentChannelIds()).not.toContain(singleChannel);
    });
  });

  describe("觀看時數重算與下修同步", () => {
    const WATCH_VIEWER = "viewer-watch-pg";
    const WATCH_CHANNEL = "channel-watch-pg";
    // 昨天（已關閉日）10:00、10:05、11:00 三則：區段 09:55-10:15 + 10:55-11:10 = 2100 秒
    const day = dayOffset(1);

    async function insertMessage(id: string, hour: number, minute: number): Promise<void> {
      await pg.exec(
        `INSERT INTO viewer_channel_messages
         (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
       VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
        [id, `dedup-${id}`, WATCH_VIEWER, WATCH_CHANNEL, at(1, hour, minute)]
      );
    }

    async function dailyWatch(): Promise<{ watchSeconds: number; source: string }> {
      const rows = await pg.query<{ watchSeconds: number; source: string }>(
        `SELECT "watchSeconds", source FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    }

    async function lifetimeAndSummaryMinutes(): Promise<{ lifetime: number; summary: number }> {
      const rows = await pg.query<{ lifetime: number; summary: number }>(
        `SELECT l."totalWatchTimeMinutes" AS lifetime, s."totalWatchMin" AS summary
         FROM viewer_channel_lifetime_stats l
         JOIN viewer_channel_summary s
           ON s."viewerId" = l."viewerId" AND s."channelId" = l."channelId"
        WHERE l."viewerId" = $1 AND l."channelId" = $2`,
        [WATCH_VIEWER, WATCH_CHANNEL]
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    }

    beforeAll(async () => {
      await insertViewer(WATCH_VIEWER);
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-channel-watch-pg', 'watchpgchannel', CURRENT_TIMESTAMP)`,
        [WATCH_CHANNEL]
      );
      // 覆蓋留言時段的場次：無場次日推算為 0，本組驗的是有場次日的
      // 下修/上修/實測拆欄，須有場次才有推算值
      await pg.exec(
        `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
         VALUES ('session-watch-pg', $1, $2::timestamp, $3::timestamp, CURRENT_TIMESTAMP)`,
        [WATCH_CHANNEL, at(1, 9), at(1, 13)]
      );
      await insertMessage("watch-msg-1", 10, 0);
      await insertMessage("watch-msg-2", 10, 5);
      await insertMessage("watch-msg-3", 11, 0);
      // 當日既有偏高值 7200 秒 + 另一天 3600 秒；lifetime/summary 都是舊偏高值
      await insertDaily(WATCH_VIEWER, WATCH_CHANNEL, 1, 7200, 99);
      await insertDaily(WATCH_VIEWER, WATCH_CHANNEL, 2, 3600);
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
       VALUES ('lifetime-watch', $1, $2, 999, CURRENT_TIMESTAMP)`,
        [WATCH_VIEWER, WATCH_CHANNEL]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
          "totalWatchMin", "updatedAt")
       VALUES ($1, $2, 'watchpgchannel', 'WatchPg', '', false, 888, CURRENT_TIMESTAMP)`,
        [WATCH_VIEWER, WATCH_CHANNEL]
      );
    });

    it("下修：daily 改為推算值，lifetime/summary 同步為 FLOOR(SUM/60)", async () => {
      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      expect(await dailyWatch()).toEqual({ watchSeconds: 2100, source: "message" });
      // (2100 + 3600) / 60 = 95
      expect(await lifetimeAndSummaryMinutes()).toEqual({ lifetime: 95, summary: 95 });
    });

    it("上修：daily 更新為新推算值，lifetime/summary 同步只升", async () => {
      await insertMessage("watch-msg-4", 12, 0);
      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      // 多一段 11:55-12:10 = 900 秒
      expect((await dailyWatch()).watchSeconds).toBe(3000);
      // 上修同 tx 同步，不等每日 job。(3000 + 3600) / 60 = 110
      expect(await lifetimeAndSummaryMinutes()).toEqual({ lifetime: 110, summary: 110 });
    });

    it("extension 實測列：推算更新 estimated 欄、有效值不低於實測", async () => {
      await pg.exec(
        `UPDATE viewer_channel_daily_stats SET source = 'extension', "watchSeconds" = 5000
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      expect(await dailyWatch()).toEqual({ watchSeconds: 5000, source: "extension" });
      const split = await pg.query<{
        measuredWatchSeconds: number;
        estimatedWatchSeconds: number;
      }>(
        `SELECT "measuredWatchSeconds", "estimatedWatchSeconds"
         FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      // 舊碼列（兩欄 0、watch 5000）正規化為 measured；推算重算 3000 進 estimated
      expect(split).toEqual([{ measuredWatchSeconds: 5000, estimatedWatchSeconds: 3000 }]);
    });

    it("推算下修到實測以下：有效值停在實測，lifetime/summary 同步下修", async () => {
      await pg.exec(
        `UPDATE viewer_channel_daily_stats
         SET source = 'extension', "watchSeconds" = 7200,
             "measuredWatchSeconds" = 5000, "estimatedWatchSeconds" = 7200
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      await pg.exec(
        `UPDATE viewer_channel_lifetime_stats SET "totalWatchTimeMinutes" = 180
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [WATCH_VIEWER, WATCH_CHANNEL]
      );
      await pg.exec(
        `UPDATE viewer_channel_summary SET "totalWatchMin" = 180
        WHERE "viewerId" = $1 AND "channelId" = $2`,
        [WATCH_VIEWER, WATCH_CHANNEL]
      );
      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      // 推算重算 3000、實測 5000，有效值 5000；(5000 + 3600) / 60 = 143
      expect(await dailyWatch()).toEqual({ watchSeconds: 5000, source: "extension" });
      expect(await lifetimeAndSummaryMinutes()).toEqual({ lifetime: 143, summary: 143 });
    });

    it("清除標記當天走 GREATEST：推算較低也不下修，lifetime 只升同步", async () => {
      await pg.exec(
        `UPDATE viewer_channel_daily_stats SET source = 'message', "watchSeconds" = 7200
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 00:00:00`]
      );
      await pg.exec(
        `INSERT INTO viewer_message_clear_markers (id, "viewerId", "channelId", "clearedAt")
       VALUES ('marker-watch', $1, $2, $3::timestamptz)`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(1)} 01:00:00+00`]
      );
      const before = await lifetimeAndSummaryMinutes();

      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      expect((await dailyWatch()).watchSeconds).toBe(7200);
      // 清除標記日不精確覆寫，但只升同步讓 lifetime 跟上 daily
      // 保留值。before 為 143，(7200 + 3600) / 60 = 180。
      expect(before).toEqual({ lifetime: 143, summary: 143 });
      expect(await lifetimeAndSummaryMinutes()).toEqual({ lifetime: 180, summary: 180 });
    });

    // window function 分段的真 SQL 語意。密集留言（每 9 分鐘
    // 一則、跨 1 小時）是一段而非逐段；恰 10 分鐘間隔不切段、多 1 秒切段；
    // 同 timestamp 不切段但計入 messageCount。
    it("段聚合：密集段、恰10分鐘、多1秒切段、同timestamp（WH）", async () => {
      const viewer = "viewer-seg-pg";
      const channel = "channel-seg-pg";
      await insertViewer(viewer);
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
         VALUES ($1, 'twitch-channel-seg-pg', 'segpgchannel', CURRENT_TIMESTAMP)`,
        [channel]
      );
      await pg.exec(
        `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
         VALUES ('session-seg-pg', $1, $2::timestamp, $3::timestamp, CURRENT_TIMESTAMP)`,
        [channel, at(1, 9), at(1, 12)]
      );
      const times = [
        "10:00:00",
        "10:00:00", // 同 timestamp
        "10:09:00",
        "10:18:00",
        "10:27:00",
        "10:36:00",
        "10:45:00",
        "10:54:00",
        "11:03:00",
        "11:13:00", // 恰 10 分鐘，不切段
        "11:23:01", // 10 分 1 秒，切段
      ];
      for (const [i, time] of times.entries()) {
        await pg.exec(
          `INSERT INTO viewer_channel_messages
           (id, "messageDedupKey", "viewerId", "channelId", "messageType", timestamp)
           VALUES ($1, $2, $3, $4, 'CHAT', $5::timestamp)`,
          [`seg-msg-${i}`, `dedup-seg-${i}`, viewer, channel, `${dayKey(1)} ${time}`]
        );
      }

      const ok = await updateViewerWatchTime(viewer, channel, day, {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      const rows = await pg.query<{ watchSeconds: number; messageCount: number }>(
        `SELECT "watchSeconds", "messageCount" FROM viewer_channel_daily_stats
         WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [viewer, channel, `${dayKey(1)} 00:00:00`]
      );
      // 段一 09:55-11:23 = 5280 秒；段二起點 max(11:18:01, 段一終點 11:23)
      // 至 11:33:01 = 601 秒；合計 5881 秒、11 則
      expect(rows).toEqual([{ watchSeconds: 5881, messageCount: 11 }]);
    });

    it("無訊息日不建列；allowOverwrite=false 不動既有列", async () => {
      const ok = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, dayOffset(3), {
        allowOverwrite: true,
      });
      expect(ok).toBe(true);
      const rows = await pg.query(
        `SELECT id FROM viewer_channel_daily_stats
        WHERE "viewerId" = $1 AND "channelId" = $2 AND date = $3::timestamp`,
        [WATCH_VIEWER, WATCH_CHANNEL, `${dayKey(3)} 00:00:00`]
      );
      expect(rows).toHaveLength(0);

      const skipped = await updateViewerWatchTime(WATCH_VIEWER, WATCH_CHANNEL, day);
      expect(skipped).toBe(true);
      expect((await dailyWatch()).watchSeconds).toBe(7200);
    });
  });
});
