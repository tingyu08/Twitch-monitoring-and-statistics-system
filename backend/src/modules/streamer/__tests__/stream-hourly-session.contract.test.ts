/**
 * 第 6 輪審查 BO N1：BFF viewerTrends 與 stream-hourly 的契約測試。
 *
 * 舊流程把 ViewerTrendPoint.date（完整 ISO timestamp）原樣傳給 stream-hourly，
 * BK 改為只收 YYYY-MM-DD 後一律 400，時段分析永遠無資料。新契約：BFF 每個點都帶
 * sessionId，前端以 sessionId 查詢，同日多場也能選到正確那一場。
 */

jest.mock("@prisma/client", () => {
  const sqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
  });
  return {
    Prisma: { sql: sqlTag, join: (parts: unknown[]) => parts, empty: {}, raw: (s: string) => s },
    PrismaClient: jest.fn().mockImplementation(() => ({})),
  };
});

interface FakeSession {
  id: string;
  channelId: string;
  startedAt: Date;
  title: string;
  category: string;
  avgViewers: number;
  peakViewers: number;
  durationSeconds: number;
  endedAt: Date | null;
  metrics: Array<{ timestamp: Date; viewerCount: number }>;
}

const SESSIONS: FakeSession[] = [
  {
    id: "sess-morning",
    channelId: "ch-contract",
    startedAt: new Date("2026-03-10T02:00:00.000Z"),
    title: "Morning",
    category: "Chess",
    avgViewers: 10,
    peakViewers: 12,
    durationSeconds: 3600,
    endedAt: new Date("2026-03-10T03:00:00.000Z"),
    metrics: [{ timestamp: new Date("2026-03-10T02:00:00.000Z"), viewerCount: 11 }],
  },
  {
    id: "sess-evening",
    channelId: "ch-contract",
    startedAt: new Date("2026-03-10T14:00:00.000Z"),
    title: "Evening",
    category: "Chess",
    avgViewers: 50,
    peakViewers: 60,
    durationSeconds: 3600,
    endedAt: new Date("2026-03-10T15:00:00.000Z"),
    metrics: [{ timestamp: new Date("2026-03-10T14:00:00.000Z"), viewerCount: 55 }],
  },
  {
    id: "sess-other-channel",
    channelId: "ch-other",
    startedAt: new Date("2026-03-10T14:00:00.000Z"),
    title: "Other",
    category: "Chess",
    avgViewers: 999,
    peakViewers: 999,
    durationSeconds: 3600,
    endedAt: new Date("2026-03-10T15:00:00.000Z"),
    metrics: [{ timestamp: new Date("2026-03-10T14:00:00.000Z"), viewerCount: 999 }],
  },
];

type Where = {
  id?: string;
  channelId?: string;
  startedAt?: { gte?: Date; lt?: Date };
};

function matches(session: FakeSession, where: Where): boolean {
  if (where.id !== undefined && session.id !== where.id) return false;
  if (where.channelId !== undefined && session.channelId !== where.channelId) return false;
  if (where.startedAt?.gte && session.startedAt < where.startedAt.gte) return false;
  if (where.startedAt?.lt && session.startedAt >= where.startedAt.lt) return false;
  return true;
}

function mockSortedMatches(where: Where): FakeSession[] {
  return SESSIONS.filter((s) => matches(s, where)).sort(
    (a, b) => a.startedAt.getTime() - b.startedAt.getTime()
  );
}

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn().mockResolvedValue([]),
    streamSession: {
      findMany: jest.fn(async ({ where }: { where: Where }) => mockSortedMatches(where)),
      findFirst: jest.fn(async ({ where }: { where: Where }) => mockSortedMatches(where)[0] ?? null),
    },
  },
}));

jest.mock("../../../services/twitch-video.service", () => ({
  twurpleVideoService: { syncVideos: jest.fn(), syncClips: jest.fn() },
}));

import type { Request, Response } from "express";
import { getChannelGameStatsAndViewerTrendsForRange } from "../streamer.service";
import { getPublicStreamHourlyHandler } from "../streamer-stats.controller";
import { cacheManager } from "../../../utils/cache-manager";

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as unknown as Response & { status: jest.Mock; json: jest.Mock };
}

async function fetchHourly(channelId: string, query: Record<string, string>) {
  const req = { params: { streamerId: channelId }, query } as unknown as Request;
  const res = mockRes();
  await getPublicStreamHourlyHandler(req, res);
  return res;
}

describe("BFF viewerTrends -> stream-hourly contract (第 6 輪審查 BO N1)", () => {
  beforeEach(() => {
    cacheManager.clear();
  });

  it("every BFF trend point's sessionId resolves to that exact session's hourly data", async () => {
    const { viewerTrends } = await getChannelGameStatsAndViewerTrendsForRange(
      "ch-contract",
      new Date("2026-03-10T00:00:00.000Z"),
      new Date("2026-03-11T00:00:00.000Z")
    );

    expect(viewerTrends.map((p) => p.sessionId)).toEqual(["sess-morning", "sess-evening"]);

    // 同日第二場：以 sessionId 查詢要拿到第二場，而不是同日最早一場
    const second = viewerTrends[1];
    const res = await fetchHourly("ch-contract", { sessionId: second.sessionId });
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith([
      { timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 },
    ]);

    const first = viewerTrends[0];
    const resFirst = await fetchHourly("ch-contract", { sessionId: first.sessionId });
    expect(resFirst.json).toHaveBeenCalledWith([
      { timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 },
    ]);
  });

  // 第 6 輪審查 HH/HM：未結束場次只進短 TTL 快取，不進 30 分鐘長快取
  it("caches live session hourly only briefly, not in the long cache", async () => {
    const live = SESSIONS[0];
    const originalEndedAt = live.endedAt;
    live.endedAt = null;
    try {
      const res1 = await fetchHourly("ch-contract", { sessionId: "sess-morning" });
      expect(res1.json).toHaveBeenCalledWith([
        { timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 },
      ]);
      live.metrics[0].viewerCount = 42;
      const res2 = await fetchHourly("ch-contract", { sessionId: "sess-morning" });
      // 短 TTL 內回快取值（HM）；長快取鍵不得存在（HH）
      expect(res2.json).toHaveBeenCalledWith([
        { timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 },
      ]);
      expect(
        cacheManager.get(
          "channel:ch-contract:streamhourly:session:sess-morning:ended:" +
            new Date("2026-03-10T03:00:00.000Z").getTime()
        )
      ).toBeNull();
    } finally {
      live.endedAt = originalEndedAt;
      live.metrics[0].viewerCount = 11;
    }
  });

  it("rejects a sessionId that belongs to another channel with 404", async () => {
    const res = await fetchHourly("ch-contract", { sessionId: "sess-other-channel" });
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it("legacy frontend passing BFF date (full ISO timestamp) still gets that session", async () => {
    const { viewerTrends } = await getChannelGameStatsAndViewerTrendsForRange(
      "ch-contract",
      new Date("2026-03-10T00:00:00.000Z"),
      new Date("2026-03-11T00:00:00.000Z")
    );
    const res = await fetchHourly("ch-contract", { date: viewerTrends[1].date });
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith([
      { timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 },
    ]);
  });
});
