/**
 * endOpenSessionsForDisabledChannels bulk SQL 真 PostgreSQL 整合測試。
 * mock 驗不到上限 CASE、duration 與 endedAt
 * 一致性、isMonitored 篩選。TEST_POSTGRES_URL 有設定時才執行（CI 已設）。
 * 本支鎖 SQL 語意。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("stream_session_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import {
  endOpenSessionsForDisabledChannels,
  endStreamSession,
  enqueueWatchTimeRecalcForSessionEnd,
} from "../stream-session.service";

const pg = createPgTestDb("stream_session_pg");

async function insertChannel(id: string, isMonitored: boolean): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, id, isMonitored]
  );
}

async function insertSession(
  id: string,
  channelId: string,
  startedAtSql: string,
  avgViewers: number | null
): Promise<void> {
  await pg.exec(
    `INSERT INTO stream_sessions (id, "channelId", "startedAt", "avgViewers", "updatedAt")
     VALUES ($1, $2, ${startedAtSql}, $3, CURRENT_TIMESTAMP)`,
    [id, channelId, avgViewers]
  );
}

async function insertMetric(sessionId: string, timestampSql: string, viewerCount: number) {
  await pg.exec(
    `INSERT INTO stream_metrics (id, "streamSessionId", "viewerCount", "timestamp")
     VALUES ($1, $2, $3, ${timestampSql})`,
    [`m-${sessionId}-${viewerCount}-${Math.random()}`, sessionId, viewerCount]
  );
}

async function insertViewer(id: string): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`]
  );
}

async function insertMessage(
  viewerId: string,
  channelId: string,
  timestampSql: string
): Promise<void> {
  const key = `${viewerId}-${channelId}-${timestampSql}`;
  await pg.exec(
    `INSERT INTO viewer_channel_messages
       (id, "messageDedupKey", "viewerId", "channelId", "messageType", "timestamp")
     VALUES ($1, $2, $3, $4, 'CHAT', ${timestampSql})`,
    [key, key, viewerId, channelId]
  );
}

interface QueueRow {
  viewerId: string;
  channelId: string;
  date: string;
  createdAt: Date;
}

async function queueRows(channelId: string): Promise<QueueRow[]> {
  return pg.query<QueueRow>(
    `SELECT "viewerId", "channelId", date::text AS date, "createdAt"
     FROM watch_time_recalc_queue WHERE "channelId" = $1 ORDER BY "viewerId"`,
    [channelId]
  );
}

interface SessionRow {
  id: string;
  endedAt: Date | null;
  durationSeconds: number | null;
  avgViewers: number | null;
}

async function sessionRow(id: string): Promise<SessionRow> {
  const rows = await pg.query<SessionRow>(
    `SELECT id, "endedAt", "durationSeconds", "avgViewers" FROM stream_sessions WHERE id = $1`,
    [id]
  );
  return rows[0]!;
}

describePg("endOpenSessionsForDisabledChannels (WL)", () => {
  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));

  it("中斷場次以 lastMetric 結束、不灌大；正常場次以 NOW 結束；監控中頻道不關", async () => {
    // 停用頻道 + 中斷 3 天的場次：最後 metric 在開播後 55 分鐘
    await insertChannel("ch-disabled", false);
    await insertSession("s-interrupted", "ch-disabled", "NOW() - interval '3 days'", 10);
    await insertMetric("s-interrupted", "NOW() - interval '3 days' + interval '55 minutes'", 40);
    await insertMetric("s-interrupted", "NOW() - interval '3 days' + interval '50 minutes'", 44);

    // 停用頻道 + 正常場次：metric 在門檻內，endedAt≈NOW
    await insertSession("s-normal", "ch-disabled", "NOW() - interval '1 hour'", 10);
    await insertMetric("s-normal", "NOW() - interval '5 minutes'", 100);

    // 停用頻道 + 無 metric 場次：無上限可套，以 NOW 結束、保留 avgViewers
    await insertSession("s-no-metric", "ch-disabled", "NOW() - interval '2 hours'", 77);

    // 仍監控中頻道（剛被重新追蹤）：不可關
    await insertChannel("ch-monitored", true);
    await insertSession("s-monitored", "ch-monitored", "NOW() - interval '3 days'", 10);
    await insertMetric("s-monitored", "NOW() - interval '3 days' + interval '55 minutes'", 40);

    // AIZ：關台前窗口留言者排重算待辦。s-interrupted 上限結束在
    // 開播後 55 分鐘：+50 分留言在窗口內、+44 分在窗口外（下界
    // +45 分）、上限後 +2 小時留言無上界也入列；s-normal 窗口內
    // 留言入列；監控中頻道場次未關、其留言者不入列。
    for (const viewerId of ["v-in", "v-out", "v-after", "v-normal", "v-monitored"]) {
      await insertViewer(viewerId);
    }
    await insertMessage("v-in", "ch-disabled", "NOW() - interval '3 days' + interval '50 minutes'");
    await insertMessage(
      "v-out",
      "ch-disabled",
      "NOW() - interval '3 days' + interval '44 minutes'"
    );
    await insertMessage("v-after", "ch-disabled", "NOW() - interval '3 days' + interval '2 hours'");
    await insertMessage("v-normal", "ch-disabled", "NOW() - interval '5 minutes'");
    await insertMessage(
      "v-monitored",
      "ch-monitored",
      "NOW() - interval '3 days' + interval '50 minutes'"
    );

    const closed = await prisma.$transaction((tx) =>
      endOpenSessionsForDisabledChannels(tx, ["ch-disabled", "ch-monitored"])
    );
    expect(closed).toBe(3);

    const interrupted = await sessionRow("s-interrupted");
    expect(interrupted.durationSeconds).toBe(55 * 60);
    expect(interrupted.avgViewers).toBe(42);

    const normal = await sessionRow("s-normal");
    expect(normal.durationSeconds).toBeGreaterThanOrEqual(3595);
    expect(normal.durationSeconds).toBeLessThanOrEqual(3605);
    expect(normal.avgViewers).toBe(100);

    const noMetric = await sessionRow("s-no-metric");
    expect(noMetric.durationSeconds).toBeGreaterThanOrEqual(7195);
    expect(noMetric.durationSeconds).toBeLessThanOrEqual(7205);
    expect(noMetric.avgViewers).toBe(77);

    const monitored = await sessionRow("s-monitored");
    expect(monitored.endedAt).toBeNull();
    expect(monitored.durationSeconds).toBeNull();

    // 窗口內與上限後留言者入列，窗口外與未關場次者不入列
    const queued = await queueRows("ch-disabled");
    expect(queued.map((row) => row.viewerId)).toEqual(["v-after", "v-in", "v-normal"]);
    expect(await queueRows("ch-monitored")).toEqual([]);

    // 重跑 bulk：無新關閉場次，不重複排待辦
    const closedAgain = await prisma.$transaction((tx) =>
      endOpenSessionsForDisabledChannels(tx, ["ch-disabled", "ch-monitored"])
    );
    expect(closedAgain).toBe(0);
    expect(await queueRows("ch-disabled")).toHaveLength(3);
  });

  it("endStreamSession：窗口內入列、邊界與窗口外不入列、既有待辦保留 createdAt、重複結束不重排 (AIZ)", async () => {
    await insertChannel("ch-end", true);
    await insertSession("s-end", "ch-end", "'2026-03-11T10:00:00'::timestamp", 10);
    await insertMetric("s-end", "'2026-03-11T10:55:00'::timestamp", 40);
    for (const viewerId of ["v-e1", "v-e2", "v-e3", "v-e4"]) {
      await insertViewer(viewerId);
    }
    // endedAt=11:00，窗口 (10:50, ∞)：10:55 入列、10:49 與恰
    // 10:50 不入列、11:30（結束後留言、無上界）入列
    await insertMessage("v-e1", "ch-end", "'2026-03-11T10:20:00'::timestamp");
    await insertMessage("v-e1", "ch-end", "'2026-03-11T10:55:00'::timestamp");
    await insertMessage("v-e2", "ch-end", "'2026-03-11T10:49:00'::timestamp");
    await insertMessage("v-e3", "ch-end", "'2026-03-11T10:50:00'::timestamp");
    await insertMessage("v-e4", "ch-end", "'2026-03-11T11:30:00'::timestamp");
    // v-e1 已有訊息 flush 排的待辦：DO UPDATE 鎖列但保留 createdAt
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date, "createdAt")
       VALUES ('v-e1', 'ch-end', '2026-03-11'::date, '2026-03-11T10:56:00Z'::timestamptz)`
    );

    const before = Date.now();
    const result = await endStreamSession({
      session: {
        id: "s-end",
        channelId: "ch-end",
        startedAt: new Date("2026-03-11T10:00:00.000Z"),
      },
      endedAtOverride: new Date("2026-03-11T11:00:00.000Z"),
    });
    expect(result.ended).toBe(true);

    const queued = await queueRows("ch-end");
    expect(queued.map((row) => row.viewerId)).toEqual(["v-e1", "v-e4"]);
    expect(queued[0]?.date).toBe("2026-03-11");
    expect(new Date(queued[0]!.createdAt).toISOString()).toBe("2026-03-11T10:56:00.000Z");
    // 新待辦 createdAt 回撥約 2 分鐘，補撈年齡門檻（60 秒）撈得到
    const newCreatedAt = new Date(queued[1]!.createdAt).getTime();
    expect(newCreatedAt).toBeLessThan(before - 60_000);
    expect(newCreatedAt).toBeGreaterThan(before - 5 * 60_000);

    // 重複結束：count=0 不重排，待辦不變
    const again = await endStreamSession({
      session: {
        id: "s-end",
        channelId: "ch-end",
        startedAt: new Date("2026-03-11T10:00:00.000Z"),
      },
      endedAtOverride: new Date("2026-03-11T11:00:00.000Z"),
    });
    expect(again.ended).toBe(false);
    const queuedAgain = await queueRows("ch-end");
    expect(queuedAgain).toHaveLength(2);
    expect(new Date(queuedAgain[1]!.createdAt).getTime()).toBe(newCreatedAt);
  });

  it("待辦入列 DO UPDATE 鎖既有列：重算 DELETE 等結束交易 commit (AIZ)", async () => {
    await insertChannel("ch-race", true);
    await insertSession("s-race", "ch-race", "'2026-03-11T10:00:00'::timestamp", 10);
    await insertViewer("v-r1");
    await insertMessage("v-r1", "ch-race", "'2026-03-11T10:55:00'::timestamp");
    await pg.exec(
      `INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
       VALUES ('v-r1', 'ch-race', '2026-03-11'::date)`
    );

    // 結束交易：寫 endedAt + 入列後停在 gate 不 commit
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredGate = resolve;
    });
    const endTx = prisma.$transaction(async (tx) => {
      await tx.streamSession.updateMany({
        where: { id: "s-race", endedAt: null },
        data: { endedAt: new Date("2026-03-11T11:00:00.000Z"), durationSeconds: 3600 },
      });
      await enqueueWatchTimeRecalcForSessionEnd(tx, ["s-race"]);
      enteredGate();
      await gate;
    });
    await entered;

    // 重算交易的 DELETE 應被 DO UPDATE 列鎖擋住；若改回
    // DO NOTHING，DELETE 立刻完成、重算以 endedAt=null 讀場次
    let deleteDone = false;
    const deleteTx =
      prisma.$executeRaw`DELETE FROM watch_time_recalc_queue WHERE "viewerId" = 'v-r1'`.then(() => {
        deleteDone = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(deleteDone).toBe(false);

    releaseGate();
    await endTx;
    await deleteTx;
    expect(deleteDone).toBe(true);
    // DELETE 之後讀場次必見 endedAt（重算 loadStreamSessions 同序）
    const row = await sessionRow("s-race");
    expect(row.endedAt).not.toBeNull();
  });
});
