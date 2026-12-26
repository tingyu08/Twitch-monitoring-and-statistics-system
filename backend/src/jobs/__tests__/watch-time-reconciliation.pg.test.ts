/**
 * 觀看時數唯讀對帳 raw SQL 的真 PostgreSQL 整合測試（第 6 輪審查 AEA，
 * rescore-2 #39）。
 *
 * 單元測試 mock 掉 $queryRaw，只驗回傳形狀與 SQL 字串；reconcileTable 的
 * FLOOR(SUM(watchSeconds)/60)、±1 分鐘容忍邊界、stored 無 daily 時以 0
 * 計、daily 有列但 stored 缺列另計 missing、零時數已關閉日的資格排除
 * （source/日期/暫停/匿名/未同意/collectDailyWatchTime=false）都驗不到
 * 語意。這支在獨立 schema 種精確配對矩陣，走公開入口 run(now)，
 * 並斷言對帳不改任何資料。觀看時數單一來源規則（#52）待使用者決策，
 * 本批只測現行唯讀行為、不改語意。TEST_POSTGRES_URL 未設時整檔 skip
 * （CI 已設 postgres:17）；本機 PGlite 須 --runInBand，CI 為準。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("wt_recon_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { WatchTimeReconciliationJob } from "../watch-time-reconciliation.job";

const pg = createPgTestDb("wt_recon_pg");

function dayKey(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function insertViewer(
  id: string,
  opts: { paused?: boolean; anonymized?: boolean; consented?: boolean } = {}
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers
       (id, "twitchUserId", "displayName", "consentedAt", "collectionPaused",
        "isAnonymized", "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, CURRENT_TIMESTAMP)`,
    [
      id,
      `twitch-${id}`,
      id,
      opts.consented === false ? null : `${dayKey(30)} 00:00:00`,
      opts.paused ?? false,
      opts.anonymized ?? false,
    ]
  );
}

async function insertChannel(id: string): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, `login-${id}`]
  );
}

let dailySeq = 0;
async function insertDaily(
  viewerId: string,
  channelId: string,
  daysAgo: number,
  watchSeconds: number,
  messageCount = 0,
  source = "extension"
): Promise<void> {
  dailySeq += 1;
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", source, "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, CURRENT_TIMESTAMP)`,
    [
      `daily-recon-${dailySeq}`,
      viewerId,
      channelId,
      `${dayKey(daysAgo)} 00:00:00`,
      watchSeconds,
      messageCount,
      source,
    ]
  );
}

async function insertLifetime(viewerId: string, channelId: string, minutes: number): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_lifetime_stats
       (id, "viewerId", "channelId", "totalWatchTimeMinutes", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [`lifetime-${viewerId}-${channelId}`, viewerId, channelId, minutes]
  );
}

async function insertSummary(viewerId: string, channelId: string, minutes: number): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_summary
       ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
        "totalWatchMin", "updatedAt")
     VALUES ($1, $2, 'recon', 'Recon', '', false, $3, CURRENT_TIMESTAMP)`,
    [viewerId, channelId, minutes]
  );
}

/**
 * 配對矩陣（daily 分鐘 / lifetime / summary）：
 * A 61/101/61 偏高40（1859+1859 先加總再 FLOOR=61，逐列取整會是 60）；
 * B 120/50/缺 偏低70；C 60/61/61 容忍+1；D 60/59/缺 容忍-1；
 * E 60/60/60 精確；F 無/2/200 stored 無 daily、偏高恰 2（釘容忍上限）；
 * G 30/缺/28 lifetime 缺列、summary 偏低恰 2；
 * H 45/缺/缺 兩表皆缺列，且配對鍵為 A 的 viewer × B 的 channel
 * （JOIN/NOT EXISTS 拿掉任一半鍵都會讓計數變）。
 */
const PAIRS: Array<{
  key: string;
  dailySeconds: number[] | null;
  lifetime: number | null;
  summary: number | null;
}> = [
  { key: "a", dailySeconds: [1859, 1859], lifetime: 101, summary: 61 },
  { key: "b", dailySeconds: [3600, 3659], lifetime: 50, summary: null },
  { key: "c", dailySeconds: [3600], lifetime: 61, summary: 61 },
  { key: "d", dailySeconds: [3600], lifetime: 59, summary: null },
  { key: "e", dailySeconds: [3600], lifetime: 60, summary: 60 },
  { key: "f", dailySeconds: null, lifetime: 2, summary: 200 },
  { key: "g", dailySeconds: [1800], lifetime: null, summary: 28 },
  { key: "h", dailySeconds: [2700], lifetime: null, summary: null },
];

/**
 * 零時數已關閉日矩陣：每列都配 exact 的 lifetime/summary（不污染漂移計數，
 * 只增加 totalPairs）。eligible 2 列，其餘各因一個條件被排除。
 */
const ZERO_CASES: Array<{
  key: string;
  viewerOpts?: { paused?: boolean; anonymized?: boolean; consented?: boolean };
  consentCollect?: boolean;
  daysAgo: number;
  watchSeconds: number;
  messageCount: number;
  source: string;
}> = [
  { key: "eligible-noconsentrow", daysAgo: 1, watchSeconds: 0, messageCount: 3, source: "chat" },
  {
    key: "eligible-consenttrue",
    consentCollect: true,
    daysAgo: 2,
    watchSeconds: 0,
    messageCount: 1,
    source: "chat",
  },
  { key: "excl-message-source", daysAgo: 1, watchSeconds: 0, messageCount: 3, source: "message" },
  { key: "excl-today", daysAgo: 0, watchSeconds: 0, messageCount: 3, source: "chat" },
  { key: "excl-no-messages", daysAgo: 1, watchSeconds: 0, messageCount: 0, source: "chat" },
  { key: "excl-has-watch", daysAgo: 1, watchSeconds: 60, messageCount: 3, source: "chat" },
  {
    key: "excl-paused",
    viewerOpts: { paused: true },
    daysAgo: 1,
    watchSeconds: 0,
    messageCount: 3,
    source: "chat",
  },
  {
    key: "excl-anonymized",
    viewerOpts: { anonymized: true },
    daysAgo: 1,
    watchSeconds: 0,
    messageCount: 3,
    source: "chat",
  },
  {
    key: "excl-not-consented",
    viewerOpts: { consented: false },
    daysAgo: 1,
    watchSeconds: 0,
    messageCount: 3,
    source: "chat",
  },
  {
    key: "excl-collect-off",
    consentCollect: false,
    daysAgo: 1,
    watchSeconds: 0,
    messageCount: 3,
    source: "chat",
  },
];

async function seedAll(): Promise<void> {
  for (const pair of PAIRS) {
    // H 用 A 的 viewer × B 的 channel：配對鍵任一半被拿掉都會誤配
    const viewerId = pair.key === "h" ? "viewer-recon-a" : `viewer-recon-${pair.key}`;
    const channelId = pair.key === "h" ? "channel-recon-b" : `channel-recon-${pair.key}`;
    if (pair.key !== "h") {
      await insertViewer(viewerId);
      await insertChannel(channelId);
    }
    if (pair.dailySeconds) {
      for (const [index, seconds] of pair.dailySeconds.entries()) {
        await insertDaily(viewerId, channelId, index + 1, seconds);
      }
    }
    if (pair.lifetime !== null) await insertLifetime(viewerId, channelId, pair.lifetime);
    if (pair.summary !== null) await insertSummary(viewerId, channelId, pair.summary);
  }
  for (const zeroCase of ZERO_CASES) {
    const viewerId = `viewer-recon-zero-${zeroCase.key}`;
    const channelId = `channel-recon-zero-${zeroCase.key}`;
    await insertViewer(viewerId, zeroCase.viewerOpts);
    await insertChannel(channelId);
    if (zeroCase.consentCollect !== undefined) {
      await pg.exec(
        `INSERT INTO viewer_privacy_consents
           (id, "viewerId", "collectDailyWatchTime", "updatedAt")
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
        [`consent-${zeroCase.key}`, viewerId, zeroCase.consentCollect]
      );
    }
    await insertDaily(
      viewerId,
      channelId,
      zeroCase.daysAgo,
      zeroCase.watchSeconds,
      zeroCase.messageCount,
      zeroCase.source
    );
    const exactMinutes = Math.floor(zeroCase.watchSeconds / 60);
    await insertLifetime(viewerId, channelId, exactMinutes);
    await insertSummary(viewerId, channelId, exactMinutes);
  }
}

describePg("watch-time-reconciliation 對帳（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("空表：全 0 且無漂移", async () => {
    const result = await new WatchTimeReconciliationJob().run(new Date());
    expect(result).toMatchObject({
      lifetime: { totalPairs: 0, higherPairs: 0, lowerPairs: 0, missingStoredPairs: 0 },
      summary: { totalPairs: 0, higherPairs: 0, lowerPairs: 0, missingStoredPairs: 0 },
      zeroWatchClosedDays: 0,
      hasDrift: false,
    });
  });

  it("偏高/偏低/容忍邊界/缺列計數精確，且不改資料", async () => {
    await seedAll();
    const contentSql = `SELECT
        (SELECT COALESCE(SUM("totalWatchTimeMinutes"), 0) FROM viewer_channel_lifetime_stats)::text
          AS lifetime,
        (SELECT COALESCE(SUM("totalWatchMin"), 0) FROM viewer_channel_summary)::text AS summary,
        (SELECT COALESCE(SUM("watchSeconds"), 0) FROM viewer_channel_daily_stats)::text AS daily,
        (SELECT COUNT(*) FROM viewer_channel_lifetime_stats)::text AS "lifetimeCount",
        (SELECT COUNT(*) FROM viewer_channel_summary)::text AS "summaryCount"`;
    const before = await pg.query<Record<string, string>>(contentSql);

    const result = await new WatchTimeReconciliationJob().run(new Date());
    expect(result).not.toBeNull();
    // lifetime：矩陣 6 列 + 零時數矩陣 10 列 exact
    expect(result!.lifetime).toEqual({
      table: "lifetime",
      totalPairs: 6 + ZERO_CASES.length,
      higherPairs: 2,
      lowerPairs: 1,
      maxHigherDiffMinutes: 40,
      maxLowerDiffMinutes: 70,
      missingStoredPairs: 2,
    });
    // summary：矩陣 5 列 + 零時數矩陣 10 列 exact
    expect(result!.summary).toEqual({
      table: "summary",
      totalPairs: 5 + ZERO_CASES.length,
      higherPairs: 1,
      lowerPairs: 1,
      maxHigherDiffMinutes: 200,
      maxLowerDiffMinutes: 2,
      missingStoredPairs: 3,
    });
    expect(result!.zeroWatchClosedDays).toBe(2);
    expect(result!.hasDrift).toBe(true);

    const after = await pg.query<Record<string, string>>(contentSql);
    expect(after).toEqual(before);
  });
});
