import type { PartialWithUndefined } from "../../../utils/omit-undefined";
import type { Response } from "express";
import type { AuthRequest } from "../../auth/auth.middleware";

// 部分 mock——channelExists 用真實作打 prisma mock，findUnique 參數/順序
// 斷言搬移前後不變；只 mock getViewerMessageStats（快取聚合另有 service 測試）
jest.mock("../viewer-message-stats.service", () => ({
  ...jest.requireActual("../viewer-message-stats.service"),
  getViewerMessageStats: jest.fn(),
}));

jest.mock("../../../db/prisma", () => ({
  prisma: {
    channel: { findUnique: jest.fn().mockResolvedValue({ id: "channel1" }) },
    viewerPrivacyConsent: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";
import { getViewerMessageStats } from "../viewer-message-stats.service";
import { ViewerMessageStatsController } from "../viewer-message-stats.controller";

function makeReq(overrides: PartialWithUndefined<AuthRequest> = {}): AuthRequest {
  return {
    params: {},
    query: {},
    body: {},
    user: { viewerId: "viewer1", role: "viewer" },
    ...overrides,
  } as AuthRequest;
}

function makeRes() {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  } as unknown as Response & { status: jest.Mock; json: jest.Mock };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

describe("ViewerMessageStatsController unit", () => {
  let controller: ViewerMessageStatsController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new ViewerMessageStatsController();
  });

  it("returns 400 when viewerId or channelId is missing", async () => {
    const req = makeReq({ params: { viewerId: "viewer1" } as AuthRequest["params"] });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: "viewerId and channelId are required",
      code: "BAD_REQUEST",
    });
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it("returns 403 when a streamer-role user requests a different viewerId", async () => {
    const req = makeReq({
      params: { viewerId: "other-viewer", channelId: "channel1" } as AuthRequest["params"],
      user: {
        viewerId: "viewer1",
        streamerId: "streamer1",
        twitchUserId: "tw1",
        displayName: "Streamer",
        role: "streamer",
        tokenType: "access",
      },
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it("returns 403 when the authenticated user has no viewerId", async () => {
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      user: {
        streamerId: "streamer1",
        twitchUserId: "tw1",
        displayName: "Streamer",
        role: "streamer",
        tokenType: "access",
      },
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Forbidden", code: "FORBIDDEN" });
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it("returns 403 when req.user is missing", async () => {
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      user: undefined,
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  // 超出範圍年份回 400 且不呼叫 service；只傳一邊合法值照常通過
  it.each([
    [{ endDate: "-271821-04-20" }],
    [{ endDate: "-100000-01-01" }],
    [{ startDate: "0000-01-01" }],
    [{ startDate: "2026-01-01", endDate: "9999-12-31" }],
  ])("returns 400 for out-of-range date query %o", async (query) => {
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      query: query as AuthRequest["query"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: "Invalid date format. Use YYYY-MM-DD",
      code: "BAD_REQUEST",
    });
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it("allows a single valid date bound", async () => {
    (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      query: {
        startDate: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10),
      } as AuthRequest["query"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(getViewerMessageStats).toHaveBeenCalledWith(
      "viewer1",
      "channel1",
      new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10),
      undefined
    );
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1", hiddenSections: [] });
  });

  // start>end / 超過 365 天回 400，且不查頻道、不呼叫 service。
  // 現在只剩 effective 一段檢查（雙邊時 effective 即 parsed），
  // 雙邊與單邊案例共同鎖定該段的兩個條件。
  it.each([
    [{ startDate: "2026-02-01", endDate: "2026-01-01" }, "startDate must be before endDate"],
    [{ startDate: "2025-01-01", endDate: "2026-01-02" }, "Date range must not exceed 365 days"],
  ])("returns 400 for invalid date range %o", async (query, error) => {
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      query: query as AuthRequest["query"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error, code: "BAD_REQUEST" });
    expect(prisma.channel.findUnique).not.toHaveBeenCalled();
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it.each([
    [{ startDate: "2025-01-01", endDate: "2026-01-01" }], // 恰 365 天
    [{ startDate: "2026-01-01", endDate: "2026-01-01" }], // start == end
  ])("allows boundary date range %o", async (query) => {
    (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      query: query as AuthRequest["query"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(getViewerMessageStats).toHaveBeenCalledWith(
      "viewer1",
      "channel1",
      query.startDate,
      query.endDate
    );
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1", hiddenSections: [] });
  });

  describe("single-sided date bounds (XB, fixed clock)", () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date("2026-06-15T12:00:00.000Z") });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      [{ startDate: "2025-06-14" }, "Date range must not exceed 365 days"], // 距今 366 天
      [{ startDate: "2026-06-16" }, "startDate must be before endDate"], // 未來 start
    ])("returns 400 for single-sided bound %o", async (query, error) => {
      const req = makeReq({
        params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
        query: query as AuthRequest["query"],
      });
      const res = makeRes();

      await controller.getMessageStats(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error, code: "BAD_REQUEST" });
      expect(prisma.channel.findUnique).not.toHaveBeenCalled();
      expect(getViewerMessageStats).not.toHaveBeenCalled();
    });

    it("allows a single startDate exactly 365 days before today", async () => {
      (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
      const req = makeReq({
        params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
        query: { startDate: "2025-06-15" } as AuthRequest["query"],
      });
      const res = makeRes();

      await controller.getMessageStats(req, res);

      expect(res.status).not.toHaveBeenCalled();
      expect(getViewerMessageStats).toHaveBeenCalledWith(
        "viewer1",
        "channel1",
        "2025-06-15",
        undefined
      );
    });

    it("allows an old single endDate (range defaults to endDate minus 30 days)", async () => {
      (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
      const req = makeReq({
        params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
        query: { endDate: "2020-01-01" } as AuthRequest["query"],
      });
      const res = makeRes();

      await controller.getMessageStats(req, res);

      expect(res.status).not.toHaveBeenCalled();
      expect(getViewerMessageStats).toHaveBeenCalledWith(
        "viewer1",
        "channel1",
        undefined,
        "2020-01-01"
      );
    });
  });

  // 頻道不存在回 404，不回 200 假零資料
  it("returns 404 when the channel does not exist", async () => {
    (prisma.channel.findUnique as jest.Mock).mockResolvedValueOnce(null);
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "missing-channel" } as AuthRequest["params"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(prisma.channel.findUnique).toHaveBeenCalledWith({
      where: { id: "missing-channel" },
      select: { id: true },
    });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: "Channel not found",
      code: "CHANNEL_NOT_FOUND",
    });
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  // 存在檢查必須在 stats（快取）之前，且成功路徑真的有查頻道
  it("checks channel existence before calling the stats service", async () => {
    (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(prisma.channel.findUnique).toHaveBeenCalledWith({
      where: { id: "channel1" },
      select: { id: true },
    });
    expect((prisma.channel.findUnique as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (getViewerMessageStats as jest.Mock).mock.invocationCallOrder[0]!
    );
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1", hiddenSections: [] });
  });

  // 存在檢查 throw 回 500 且不呼叫 stats（驗 logger 同一 error 防假綠）
  it("returns 500 and skips stats when the channel lookup throws", async () => {
    const dbError = new Error("db down");
    (prisma.channel.findUnique as jest.Mock).mockRejectedValueOnce(dbError);
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Internal Server Error",
      code: "INTERNAL_ERROR",
    });
    expect(logger.error).toHaveBeenCalledWith("ViewerMessageStats", "Error getting stats", dbError);
    expect(getViewerMessageStats).not.toHaveBeenCalled();
  });

  it("allows a streamer-role user to read their own viewerId", async () => {
    (getViewerMessageStats as jest.Mock).mockResolvedValue({ channelId: "channel1" });
    const req = makeReq({
      params: { viewerId: "viewer1", channelId: "channel1" } as AuthRequest["params"],
      user: {
        viewerId: "viewer1",
        streamerId: "streamer1",
        twitchUserId: "tw1",
        displayName: "Streamer",
        role: "streamer",
        tokenType: "access",
      },
    });
    const res = makeRes();

    await controller.getMessageStats(req, res);

    expect(getViewerMessageStats).toHaveBeenCalledWith("viewer1", "channel1", undefined, undefined);
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1", hiddenSections: [] });
    expect(res.status).not.toHaveBeenCalled();
  });
});
