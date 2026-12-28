// 結束場次統一 stream-session.service。
// 上限語意以原 stream-status job 版為準；正常場次結果不得改變。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    streamSession: { findUnique: jest.fn() },
    streamMetric: { findFirst: jest.fn(), aggregate: jest.fn() },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from "../../db/prisma";
import { WriteGuardKeys } from "../../constants";
import { runWithWriteGuard } from "../../utils/job-write-guard";
import {
  endOpenSessionsForDisabledChannels,
  endStreamSession,
  resolveStreamSessionEnd,
  SESSION_END_CAP_MS,
} from "../stream-session.service";

const db = prisma as unknown as {
  $transaction: jest.Mock;
  streamSession: { findUnique: jest.Mock };
  streamMetric: { findFirst: jest.Mock; aggregate: jest.Mock };
};

// 結束交易內的寫入走 tx（session/channel/待辦入列同交易）
const tx = {
  streamSession: { updateMany: jest.fn() },
  channel: { update: jest.fn() },
  $executeRaw: jest.fn(),
};

const startedAt = new Date("2026-03-11T10:00:00.000Z");
const at = (iso: string) => new Date(`2026-03-11T${iso}.000Z`);

describe("resolveStreamSessionEnd (WL)", () => {
  it("正常場次：metric 在門檻內，endedAt 用 requested、時長不變", () => {
    expect(
      resolveStreamSessionEnd({
        startedAt,
        requestedEndedAt: at("11:00:00"),
        lastMetricAt: at("10:55:00"),
      })
    ).toEqual({ endedAt: at("11:00:00"), durationSeconds: 3600 });
  });

  it("中斷場次：requested 與 lastMetric 差超過門檻，endedAt 拉回 lastMetric", () => {
    const requested = new Date(startedAt.getTime() + 3 * 24 * 3600 * 1000);
    expect(
      resolveStreamSessionEnd({
        startedAt,
        requestedEndedAt: requested,
        lastMetricAt: at("10:55:00"),
      })
    ).toEqual({ endedAt: at("10:55:00"), durationSeconds: 3300 });
  });

  it("門檻邊界：恰等於 cap 不觸發、超過 1ms 觸發", () => {
    const lastMetricAt = at("10:30:00");
    const exact = new Date(lastMetricAt.getTime() + SESSION_END_CAP_MS);
    expect(
      resolveStreamSessionEnd({ startedAt, requestedEndedAt: exact, lastMetricAt }).endedAt
    ).toEqual(exact);
    const over = new Date(exact.getTime() + 1);
    expect(
      resolveStreamSessionEnd({ startedAt, requestedEndedAt: over, lastMetricAt }).endedAt
    ).toEqual(lastMetricAt);
  });

  it("requested 早於 startedAt：endedAt=startedAt、時長 0（不負）", () => {
    expect(
      resolveStreamSessionEnd({
        startedAt,
        requestedEndedAt: at("09:00:00"),
        lastMetricAt: null,
      })
    ).toEqual({ endedAt: startedAt, durationSeconds: 0 });
  });

  it("無 metric：無上限可套，用 requested", () => {
    const requested = new Date(startedAt.getTime() + 3 * 24 * 3600 * 1000);
    expect(
      resolveStreamSessionEnd({ startedAt, requestedEndedAt: requested, lastMetricAt: null })
        .endedAt
    ).toEqual(requested);
  });

  it("metric 早於 startedAt 且觸發上限：endedAt 不早於 startedAt", () => {
    const requested = new Date(startedAt.getTime() + 3 * 24 * 3600 * 1000);
    expect(
      resolveStreamSessionEnd({
        startedAt,
        requestedEndedAt: requested,
        lastMetricAt: at("09:00:00"),
      })
    ).toEqual({ endedAt: startedAt, durationSeconds: 0 });
  });

  it("applyCap=false（EventSub 同場即時 offline）：信任 requested 不低估", () => {
    expect(
      resolveStreamSessionEnd({
        startedAt,
        requestedEndedAt: at("12:00:00"),
        lastMetricAt: at("10:10:00"),
        applyCap: false,
      })
    ).toEqual({ endedAt: at("12:00:00"), durationSeconds: 7200 });
  });
});

describe("endStreamSession (WL)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.streamMetric.findFirst.mockResolvedValue({ timestamp: at("10:55:00") });
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: 42.4 } });
    tx.streamSession.updateMany.mockResolvedValue({ count: 1 });
    tx.channel.update.mockResolvedValue({});
    tx.$executeRaw.mockResolvedValue(1);
    db.$transaction.mockImplementation(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx));
  });

  it("條件寫入 endedAt IS NULL 並寫真平均", async () => {
    const result = await endStreamSession({
      session: { id: "s1", startedAt },
      endedAtOverride: at("11:00:00"),
    });

    expect(result).toEqual({ ended: true, endedAt: at("11:00:00"), durationSeconds: 3600 });
    expect(tx.streamSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", endedAt: null },
      data: { endedAt: at("11:00:00"), durationSeconds: 3600, avgViewers: 42 },
    });
  });

  it("中斷場次套上限：endedAt 為 lastMetric", async () => {
    const result = await endStreamSession({
      session: { id: "s1", startedAt },
      endedAtOverride: new Date(startedAt.getTime() + 3 * 24 * 3600 * 1000),
    });

    expect(result.endedAt).toEqual(at("10:55:00"));
    expect(result.durationSeconds).toBe(3300);
  });

  it("trustRequestedEndedAt 不查 lastMetric、不套上限", async () => {
    const result = await endStreamSession({
      session: { id: "s1", startedAt },
      endedAtOverride: at("12:00:00"),
      trustRequestedEndedAt: true,
    });

    expect(db.streamMetric.findFirst).not.toHaveBeenCalled();
    expect(result.durationSeconds).toBe(7200);
  });

  it("resetChannelLive：session 與 channel 同一交易寫入", async () => {
    await endStreamSession({
      session: { id: "s1", channelId: "c1", startedAt },
      endedAtOverride: at("11:00:00"),
      resetChannelLive: true,
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls[0][1]).toEqual({ maxWait: 6000, timeout: 15000 });
    expect(tx.channel.update).toHaveBeenCalledWith({
      where: { id: "c1" },
      data: { isLive: false, currentViewerCount: 0, currentStreamStartedAt: null },
    });
  });

  it("已被其他路徑結束（count=0）：不覆寫、回既有值", async () => {
    tx.streamSession.updateMany.mockResolvedValue({ count: 0 });
    db.streamSession.findUnique.mockResolvedValue({
      endedAt: at("10:50:00"),
      durationSeconds: 3000,
    });

    const result = await endStreamSession({
      session: { id: "s1", startedAt },
      endedAtOverride: at("11:00:00"),
    });

    expect(result).toEqual({ ended: false, endedAt: at("10:50:00"), durationSeconds: 3000 });
  });

  it("結束成功同交易排 watch-time 重算待辦（窗口/回撥/DO UPDATE 鎖列）", async () => {
    await endStreamSession({ session: { id: "s1", startedAt }, endedAtOverride: at("11:00:00") });

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = tx.$executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect(text).toContain("INSERT INTO watch_time_recalc_queue");
    expect(text).toContain("DO UPDATE SET");
    expect(text).not.toContain("DO NOTHING");
    // 場次 id、10 分鐘窗口、createdAt 回撥 2 分鐘
    expect(sql.values).toEqual(expect.arrayContaining(["s1", 10, 2]));
  });

  it("已被其他路徑結束（count=0）：不重排待辦，但 channel 重設仍做", async () => {
    tx.streamSession.updateMany.mockResolvedValue({ count: 0 });
    db.streamSession.findUnique.mockResolvedValue({
      endedAt: at("10:50:00"),
      durationSeconds: 3000,
    });

    const result = await endStreamSession({
      session: { id: "s1", channelId: "c1", startedAt },
      endedAtOverride: at("11:00:00"),
      resetChannelLive: true,
    });

    expect(result.ended).toBe(false);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.channel.update).toHaveBeenCalledTimes(1);
  });

  // 閘門不可重入：service 不取閘門，呼叫端外層持有真閘門時不得死鎖
  it("在真 STREAM_SESSION_END 閘門內呼叫不死鎖", async () => {
    const result = await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, () =>
      endStreamSession({ session: { id: "s1", startedAt }, endedAtOverride: at("11:00:00") })
    );

    expect(result.ended).toBe(true);
  });
});

describe("endOpenSessionsForDisabledChannels (WL)", () => {
  it("空清單直接回 0、不打 DB", async () => {
    const bulkTx = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
    await expect(endOpenSessionsForDisabledChannels(bulkTx as never, [])).resolves.toBe(0);
    expect(bulkTx.$queryRaw).not.toHaveBeenCalled();
    expect(bulkTx.$executeRaw).not.toHaveBeenCalled();
  });

  it("bulk SQL 帶上限門檻與頻道清單，RETURNING 實際關閉場次並排待辦", async () => {
    const bulkTx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "s1" }, { id: "s2" }]),
      $executeRaw: jest.fn().mockResolvedValue(3),
    };
    await expect(endOpenSessionsForDisabledChannels(bulkTx as never, ["c1", "c2"])).resolves.toBe(
      2
    );

    const sql = bulkTx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join("?")).toContain("RETURNING s.id");
    expect(sql.values).toContain(SESSION_END_CAP_MS);
    expect(sql.values).toEqual(expect.arrayContaining(["c1", "c2"]));

    expect(bulkTx.$executeRaw).toHaveBeenCalledTimes(1);
    const enqueueSql = bulkTx.$executeRaw.mock.calls[0][0] as { values: unknown[] };
    expect(enqueueSql.values).toEqual(expect.arrayContaining(["s1", "s2"]));
  });

  it("bulk 無實際關閉場次（重跑）：回 0、不排待辦", async () => {
    const bulkTx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn(),
    };
    await expect(endOpenSessionsForDisabledChannels(bulkTx as never, ["c1"])).resolves.toBe(0);
    expect(bulkTx.$executeRaw).not.toHaveBeenCalled();
  });
});
