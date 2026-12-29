/**
 * Extension 心跳 flush CTE 的真 PostgreSQL 整合測試。
 *
 * 驗證 daily 拆欄（measured/estimated、有效值取較大）/上限語意與
 * lifetime 分鐘增量（floor 差）：這些都在一條 INSERT ... ON CONFLICT 裡，mock 掉
 * prisma 的單元測試驗不到。TEST_POSTGRES_URL 有設定時才執行（CI 已設），
 * 在獨立 schema 重放 migrations 建表，走公開入口 postHeartbeatHandler +
 * flushHeartbeatBuffer。每日上限用 env 縮到 120 秒，方便驗證裁剪。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("heartbeat_pg")
);

import type { Response } from "express";
import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import type { ExtensionAuthRequest } from "../extension.middleware";

const pg = createPgTestDb("heartbeat_pg");

type Controller = typeof import("../extension.controller");
type HeartbeatService = typeof import("../heartbeat-ingest.service");
let controller: Controller;
let heartbeatService: HeartbeatService;

// 區段起點：一小時前對齊分鐘，確保在 24h 重試窗內、且不被未來裁剪
const baseMs = Math.floor((Date.now() - 3600_000) / 60_000) * 60_000;

function dateKeyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

async function seedViewerChannel(viewerId: string, channelId: string): Promise<string> {
  const channelName = `hb-${channelId}`;
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
     VALUES ($1, $2, $1, CURRENT_TIMESTAMP - interval '30 days', 2, CURRENT_TIMESTAMP)`,
    [viewerId, `twitch-${viewerId}`]
  );
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
    [channelId, `twitch-${channelId}`, channelName]
  );
  return channelName;
}

async function seedDaily(
  viewerId: string,
  channelId: string,
  watchSeconds: number,
  source: string,
  messageCount = 0
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "messageCount", source, "updatedAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, CURRENT_TIMESTAMP)`,
    [
      `daily-${viewerId}`,
      viewerId,
      channelId,
      `${dateKeyOf(baseMs)} 00:00:00`,
      watchSeconds,
      messageCount,
      source,
    ]
  );
}

async function seedLifetime(
  viewerId: string,
  channelId: string,
  totalWatchTimeMinutes: number
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_lifetime_stats
       (id, "viewerId", "channelId", "totalWatchTimeMinutes", "trackingStartedAt",
        "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [`lifetime-${viewerId}`, viewerId, channelId, totalWatchTimeMinutes]
  );
}

// 只送出不 flush：多位 viewer 要同批進 buffer 時用（資格案例）。
// extensionUser 只帶 viewerId，模擬心跳已在途、狀態在 flush 前才改變。
async function postHeartbeat(
  viewerId: string,
  channelName: string,
  startMs: number,
  duration: number
): Promise<void> {
  const res = { status: jest.fn(), json: jest.fn() } as unknown as Response;
  (res.status as jest.Mock).mockReturnValue(res);
  const req = {
    cookies: {},
    headers: {},
    extensionUser: { viewerId },
    body: { channelName, duration, timestamp: new Date(startMs).toISOString() },
  } as unknown as ExtensionAuthRequest;
  await controller.postHeartbeatHandler(req, res);
  expect(res.json).toHaveBeenCalledWith({ success: true });
}

async function postAndFlush(
  viewerId: string,
  channelName: string,
  startMs: number,
  duration: number
): Promise<void> {
  await postHeartbeat(viewerId, channelName, startMs, duration);
  await heartbeatService.flushHeartbeatBuffer();
}

async function dailyRow(
  viewerId: string,
  channelId: string
): Promise<{
  watchSeconds: number;
  measuredWatchSeconds: number;
  estimatedWatchSeconds: number;
  source: string;
  messageCount: number;
}> {
  const rows = await pg.query<{
    watchSeconds: number;
    measuredWatchSeconds: number;
    estimatedWatchSeconds: number;
    source: string;
    messageCount: number;
  }>(
    `SELECT "watchSeconds", "measuredWatchSeconds", "estimatedWatchSeconds",
            source, "messageCount" FROM viewer_channel_daily_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function lifetimeMinutes(viewerId: string, channelId: string): Promise<number> {
  const rows = await pg.query<{ totalWatchTimeMinutes: number }>(
    `SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.totalWatchTimeMinutes;
}

describePg("extension 心跳 flush（PostgreSQL）", () => {
  beforeAll(async () => {
    // 每日上限在 heartbeat service 載入時讀 env，必須在 dynamic import 前設定
    process.env.HEARTBEAT_DAILY_VIEWER_CAP_SECONDS = "120";
    controller = await import("../extension.controller");
    heartbeatService = await import("../heartbeat-ingest.service");
    await pg.init();
  });

  afterAll(async () => {
    heartbeatService._resetHeartbeatStateForTesting();
    await pg.teardown(prisma);
  });

  beforeEach(() => {
    heartbeatService._resetHeartbeatStateForTesting();
  });

  it("少量實測不蓋掉 message 推算，lifetime 與摘要不下降", async () => {
    const channelName = await seedViewerChannel("viewer-hb-msg", "channel-hb-msg");
    await seedDaily("viewer-hb-msg", "channel-hb-msg", 3600, "message", 5);
    await seedLifetime("viewer-hb-msg", "channel-hb-msg", 60);
    await pg.exec(
      `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl",
          "isLive", "totalWatchMin", "updatedAt")
       VALUES ($1, $2, $3, 'viewer-hb-msg', '', false, 60, CURRENT_TIMESTAMP)`,
      ["viewer-hb-msg", "channel-hb-msg", channelName]
    );

    await postAndFlush("viewer-hb-msg", channelName, baseMs, 60);

    // 拆欄：實測 60 進 measured、推算 3600 保留，有效值取較大；
    // seed 列是舊碼形狀（兩欄 0），寫入時正規化併回 estimated。
    // messageCount 不被心跳動到。
    expect(await dailyRow("viewer-hb-msg", "channel-hb-msg")).toEqual({
      watchSeconds: 3600,
      measuredWatchSeconds: 60,
      estimatedWatchSeconds: 3600,
      source: "extension",
      messageCount: 5,
    });
    // 有效值不變：lifetime 與摘要不下降
    expect(await lifetimeMinutes("viewer-hb-msg", "channel-hb-msg")).toBe(60);
    const summary = await pg.query<{ totalWatchMin: number }>(
      `SELECT "totalWatchMin" FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      ["viewer-hb-msg", "channel-hb-msg"]
    );
    expect(summary[0]!.totalWatchMin).toBe(60);
  });

  it("chat 列推算保留，實測進 measured 欄", async () => {
    const channelName = await seedViewerChannel("viewer-hb-chat", "channel-hb-chat");
    await seedDaily("viewer-hb-chat", "channel-hb-chat", 45, "chat", 3);
    await seedLifetime("viewer-hb-chat", "channel-hb-chat", 7);

    await postAndFlush("viewer-hb-chat", channelName, baseMs, 30);

    expect(await dailyRow("viewer-hb-chat", "channel-hb-chat")).toEqual({
      watchSeconds: 45,
      measuredWatchSeconds: 30,
      estimatedWatchSeconds: 45,
      source: "extension",
      messageCount: 3,
    });
    // 有效值 45 不變，lifetime 不動
    expect(await lifetimeMinutes("viewer-hb-chat", "channel-hb-chat")).toBe(7);
  });

  it("extension 列相加但不超每日上限，額滿後再送不增加", async () => {
    const channelName = await seedViewerChannel("viewer-hb-cap", "channel-hb-cap");
    await seedDaily("viewer-hb-cap", "channel-hb-cap", 100, "extension");
    await seedLifetime("viewer-hb-cap", "channel-hb-cap", 1);

    await postAndFlush("viewer-hb-cap", channelName, baseMs, 60);

    // 上限 120：只計入剩餘 20 秒，daily 停在 120 不是 160
    expect((await dailyRow("viewer-hb-cap", "channel-hb-cap")).watchSeconds).toBe(120);
    // floor(120/60) - floor(100/60) = 1
    expect(await lifetimeMinutes("viewer-hb-cap", "channel-hb-cap")).toBe(2);

    await postAndFlush("viewer-hb-cap", channelName, baseMs + 120_000, 30);
    expect((await dailyRow("viewer-hb-cap", "channel-hb-cap")).watchSeconds).toBe(120);
    expect(await lifetimeMinutes("viewer-hb-cap", "channel-hb-cap")).toBe(2);
  });

  it("多次 30 秒心跳以 floor 差累計分鐘，不灌水", async () => {
    const channelName = await seedViewerChannel("viewer-hb-30s", "channel-hb-30s");

    await postAndFlush("viewer-hb-30s", channelName, baseMs, 30);
    expect((await dailyRow("viewer-hb-30s", "channel-hb-30s")).watchSeconds).toBe(30);
    expect(await lifetimeMinutes("viewer-hb-30s", "channel-hb-30s")).toBe(0);

    await postAndFlush("viewer-hb-30s", channelName, baseMs + 30_000, 30);
    expect((await dailyRow("viewer-hb-30s", "channel-hb-30s")).watchSeconds).toBe(60);
    expect(await lifetimeMinutes("viewer-hb-30s", "channel-hb-30s")).toBe(1);

    await postAndFlush("viewer-hb-30s", channelName, baseMs + 60_000, 30);
    expect((await dailyRow("viewer-hb-30s", "channel-hb-30s")).watchSeconds).toBe(90);
    // 每批 ROUND(30/60)=1 的舊寫法這裡會是 3
    expect(await lifetimeMinutes("viewer-hb-30s", "channel-hb-30s")).toBe(1);
  });

  it("其他頻道的高推算不壓縮實測上限額度", async () => {
    const channelName = await seedViewerChannel("viewer-hb-est", "channel-hb-est-a");
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ('channel-hb-est-b', 'twitch-channel-hb-est-b', 'hb-channel-hb-est-b', CURRENT_TIMESTAMP)`
    );
    void channelName;
    // 頻道 A 推算 3600 秒（遠超上限 120），頻道 B 心跳 60 秒應全額計入
    await seedDaily("viewer-hb-est", "channel-hb-est-a", 3600, "message", 5);
    await postAndFlush("viewer-hb-est", "hb-channel-hb-est-b", baseMs, 60);
    const row = await dailyRow("viewer-hb-est", "channel-hb-est-b");
    expect(row.measuredWatchSeconds).toBe(60);
    expect(row.watchSeconds).toBe(60);
  });

  // 三條收集界線（同意／暫停恢復／每日開關重開）都要在真 DB 驗：
  // 單元測試的假 DB 自己造回傳列，資格查詢漏取某欄或子查詢別名寫錯時照樣綠。
  it.each([
    {
      label: "同意",
      suffix: "consent",
      applyBound: async (viewerId: string, bound: string) => {
        await pg.exec(`UPDATE viewers SET "consentedAt" = $1::timestamp WHERE id = $2`, [
          bound,
          viewerId,
        ]);
      },
    },
    {
      label: "暫停恢復",
      suffix: "bound",
      applyBound: async (viewerId: string, bound: string) => {
        await pg.exec(`UPDATE viewers SET "collectionResumedAt" = $1::timestamp WHERE id = $2`, [
          bound,
          viewerId,
        ]);
      },
    },
    {
      label: "每日開關重開",
      suffix: "daily-bound",
      applyBound: async (viewerId: string, bound: string) => {
        await pg.exec(
          `INSERT INTO viewer_privacy_consents
             (id, "viewerId", "collectDailyWatchTime", "dailyWatchTimeResumedAt", "updatedAt")
           VALUES ($1, $2, true, $3::timestamp, CURRENT_TIMESTAMP)`,
          [`consent-${viewerId}`, viewerId, bound]
        );
      },
    },
  ])("$label界線前的暫存區段不補寫，界線後正常收", async ({ suffix, applyBound }) => {
    const viewerId = `viewer-hb-${suffix}`;
    const channelId = `channel-hb-${suffix}`;
    const channelName = await seedViewerChannel(viewerId, channelId);
    // 界線在 baseMs 後 30 分鐘；baseMs（一小時前）區段是界線前暫存的
    await applyBound(
      viewerId,
      new Date(baseMs + 1800_000).toISOString().replace("T", " ").slice(0, 19)
    );
    await postAndFlush(viewerId, channelName, baseMs, 60);
    const dropped = await pg.query(
      `SELECT id FROM viewer_channel_daily_stats WHERE "viewerId" = $1`,
      [viewerId]
    );
    expect(dropped).toHaveLength(0);
    // 界線後區段（界線後 1 分鐘）正常入庫
    await postAndFlush(viewerId, channelName, baseMs + 1860_000, 60);
    expect((await dailyRow(viewerId, channelId)).measuredWatchSeconds).toBe(60);
  });

  // 資格查詢五道條件都要在真 DB 驗：單元測試的假 DB 自己決定回傳誰，
  // SQL 條件被刪或寫錯（AND/OR、子查詢關聯）照樣綠。每位不合格者只違反
  // 一項，刪掉任一條件就只有對應那位漏進來；合格者同批，交易整批失敗
  // 時不會假綠。
  it("暫停/匿名化/未同意/舊版同意/關每日開關者的在途心跳不寫入", async () => {
    const channelId = "channel-hb-elig";
    const okId = "viewer-hb-elig-ok";
    const channelName = await seedViewerChannel(okId, channelId);
    const ineligible: Array<{ viewerId: string; disqualify: () => Promise<void> }> = [
      {
        viewerId: "viewer-hb-elig-paused",
        disqualify: () =>
          pg.exec(`UPDATE viewers SET "collectionPaused" = true WHERE id = $1`, [
            "viewer-hb-elig-paused",
          ]),
      },
      {
        viewerId: "viewer-hb-elig-anon",
        disqualify: () =>
          pg.exec(`UPDATE viewers SET "isAnonymized" = true WHERE id = $1`, [
            "viewer-hb-elig-anon",
          ]),
      },
      {
        // 同意版本維持現行值，只缺同意時刻：刪掉同意時刻條件才測得出來
        viewerId: "viewer-hb-elig-noconsent",
        disqualify: () =>
          pg.exec(`UPDATE viewers SET "consentedAt" = NULL WHERE id = $1`, [
            "viewer-hb-elig-noconsent",
          ]),
      },
      {
        viewerId: "viewer-hb-elig-oldversion",
        disqualify: () =>
          pg.exec(`UPDATE viewers SET "consentVersion" = 1 WHERE id = $1`, [
            "viewer-hb-elig-oldversion",
          ]),
      },
      {
        viewerId: "viewer-hb-elig-optout",
        disqualify: () =>
          pg.exec(
            `INSERT INTO viewer_privacy_consents
               (id, "viewerId", "collectDailyWatchTime", "updatedAt")
             VALUES ($1, $2, false, CURRENT_TIMESTAMP)`,
            ["consent-viewer-hb-elig-optout", "viewer-hb-elig-optout"]
          ),
      },
    ];
    for (const { viewerId, disqualify } of ineligible) {
      await pg.exec(
        `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
         VALUES ($1, $2, $1, CURRENT_TIMESTAMP - interval '30 days', 2, CURRENT_TIMESTAMP)`,
        [viewerId, `twitch-${viewerId}`]
      );
      await disqualify();
    }

    const allIds = [okId, ...ineligible.map(({ viewerId }) => viewerId)];
    for (const viewerId of allIds) {
      await postHeartbeat(viewerId, channelName, baseMs, 60);
    }
    const written = await heartbeatService.flushHeartbeatBuffer();
    expect(written.map((heartbeat) => heartbeat.viewerId)).toEqual([okId]);

    // daily 與 dedup 都只能有合格者：不合格者的 dedup key 也不能被消耗
    const daily = await pg.query<{ viewerId: string }>(
      `SELECT "viewerId" FROM viewer_channel_daily_stats WHERE "viewerId" = ANY($1::text[])`,
      [allIds]
    );
    expect(daily.map((row) => row.viewerId)).toEqual([okId]);
    const dedups = await pg.query<{ viewerId: string }>(
      `SELECT "viewerId" FROM extension_heartbeat_dedups WHERE "viewerId" = ANY($1::text[])`,
      [allIds]
    );
    expect(dedups.map((row) => row.viewerId)).toEqual([okId]);
  });
});
