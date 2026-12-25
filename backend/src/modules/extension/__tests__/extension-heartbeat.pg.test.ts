/**
 * Extension 心跳 flush CTE 的真 PostgreSQL 整合測試（第 6 輪審查 UI）。
 *
 * 驗證 daily 列的取代/相加/上限語意與 lifetime 分鐘增量（floor 差）：
 * 這些都在一條 INSERT ... ON CONFLICT ... LEAST(CASE ...) 裡，mock 掉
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
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "updatedAt")
     VALUES ($1, $2, $1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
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

async function postAndFlush(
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
  await heartbeatService.flushHeartbeatBuffer();
}

async function dailyRow(
  viewerId: string,
  channelId: string
): Promise<{ watchSeconds: number; source: string; messageCount: number }> {
  const rows = await pg.query<{
    watchSeconds: number;
    source: string;
    messageCount: number;
  }>(
    `SELECT "watchSeconds", source, "messageCount" FROM viewer_channel_daily_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function lifetimeMinutes(viewerId: string, channelId: string): Promise<number> {
  const rows = await pg.query<{ totalWatchTimeMinutes: number }>(
    `SELECT "totalWatchTimeMinutes" FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  expect(rows).toHaveLength(1);
  return rows[0].totalWatchTimeMinutes;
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

  it("message 估算列被實測取代，負差時 lifetime 與摘要同步下修", async () => {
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

    // 取代而非相加：60 不是 3660；messageCount 不被心跳動到
    expect(await dailyRow("viewer-hb-msg", "channel-hb-msg")).toEqual({
      watchSeconds: 60,
      source: "extension",
      messageCount: 5,
    });
    // floor(60/60) - floor(3600/60) 為負：lifetime 與摘要以 daily 總和覆寫下修
    expect(await lifetimeMinutes("viewer-hb-msg", "channel-hb-msg")).toBe(1);
    const summary = await pg.query<{ totalWatchMin: number }>(
      `SELECT "totalWatchMin" FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" = $2`,
      ["viewer-hb-msg", "channel-hb-msg"]
    );
    expect(summary[0].totalWatchMin).toBe(1);
  });

  it("chat 列被實測取代（不疊加聊天估算秒數）", async () => {
    const channelName = await seedViewerChannel("viewer-hb-chat", "channel-hb-chat");
    await seedDaily("viewer-hb-chat", "channel-hb-chat", 45, "chat", 3);
    await seedLifetime("viewer-hb-chat", "channel-hb-chat", 7);

    await postAndFlush("viewer-hb-chat", channelName, baseMs, 30);

    expect(await dailyRow("viewer-hb-chat", "channel-hb-chat")).toEqual({
      watchSeconds: 30,
      source: "extension",
      messageCount: 3,
    });
    // floor(30/60) - floor(45/60) = 0，lifetime 不動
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
});
