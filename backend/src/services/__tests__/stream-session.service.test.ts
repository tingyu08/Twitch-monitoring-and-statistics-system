// 第 6 輪審查 WL（ARC-3）：結束場次統一 stream-session.service。
// 上限語意以原 stream-status job 版為準；正常場次結果不得改變。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    channel: { update: jest.fn() },
    streamSession: { updateMany: jest.fn(), findUnique: jest.fn() },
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
  channel: { update: jest.Mock };
  streamSession: { updateMany: jest.Mock; findUnique: jest.Mock };
  streamMetric: { findFirst: jest.Mock; aggregate: jest.Mock };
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
    db.streamSession.updateMany.mockResolvedValue({ count: 1 });
    db.channel.update.mockResolvedValue({});
    db.$transaction.mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops));
  });

  it("條件寫入 endedAt IS NULL 並寫真平均", async () => {
    const result = await endStreamSession({
      session: { id: "s1", startedAt },
      endedAtOverride: at("11:00:00"),
    });

    expect(result).toEqual({ ended: true, endedAt: at("11:00:00"), durationSeconds: 3600 });
    expect(db.streamSession.updateMany).toHaveBeenCalledWith({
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
    expect(db.channel.update).toHaveBeenCalledWith({
      where: { id: "c1" },
      data: { isLive: false, currentViewerCount: 0, currentStreamStartedAt: null },
    });
  });

  it("已被其他路徑結束（count=0）：不覆寫、回既有值", async () => {
    db.streamSession.updateMany.mockResolvedValue({ count: 0 });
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
    const tx = { $executeRaw: jest.fn() };
    await expect(endOpenSessionsForDisabledChannels(tx as never, [])).resolves.toBe(0);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("bulk SQL 帶上限門檻與頻道清單參數", async () => {
    const tx = { $executeRaw: jest.fn().mockResolvedValue(2) };
    await expect(endOpenSessionsForDisabledChannels(tx as never, ["c1", "c2"])).resolves.toBe(2);

    const sql = tx.$executeRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).toContain(SESSION_END_CAP_MS);
    expect(sql.values).toEqual(expect.arrayContaining(["c1", "c2"]));
  });
});
