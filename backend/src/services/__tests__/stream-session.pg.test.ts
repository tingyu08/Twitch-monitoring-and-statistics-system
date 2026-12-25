/**
 * endOpenSessionsForDisabledChannels bulk SQL 真 PostgreSQL 整合測試
 * （第 6 輪審查 WL，ARC-3）。mock 驗不到上限 CASE、duration 與 endedAt
 * 一致性、isMonitored 篩選。TEST_POSTGRES_URL 有設定時才執行（CI 已設）。
 * 呼叫端切換待 WI 合併後補，本支先鎖 SQL 語意。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("stream_session_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { endOpenSessionsForDisabledChannels } from "../stream-session.service";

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
  return rows[0];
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
  });
});
