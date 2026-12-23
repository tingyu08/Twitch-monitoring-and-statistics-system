import type { Response } from "express";
import type { AuthRequest } from "../../auth/auth.middleware";

jest.mock("../viewer-message-stats.service", () => ({
  getViewerMessageStats: jest.fn(),
}));

jest.mock("../../../db/prisma", () => ({
  prisma: { channel: { findUnique: jest.fn().mockResolvedValue({ id: "channel1" }) } },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

import { getViewerMessageStats } from "../viewer-message-stats.service";
import { ViewerMessageStatsController } from "../viewer-message-stats.controller";

function makeReq(overrides: Partial<AuthRequest> = {}): AuthRequest {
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
    expect(res.json).toHaveBeenCalledWith({ error: "viewerId and channelId are required" });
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
    expect(res.json).toHaveBeenCalledWith({ error: "Forbidden" });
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
    expect(res.json).toHaveBeenCalledWith({ error: "Forbidden" });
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

  // 第 6 輪審查 EX：超出範圍年份回 400 且不呼叫 service；只傳一邊合法值照常通過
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
    expect(res.json).toHaveBeenCalledWith({ error: "Invalid date format. Use YYYY-MM-DD" });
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
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1" });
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
    expect(res.json).toHaveBeenCalledWith({ channelId: "channel1" });
    expect(res.status).not.toHaveBeenCalled();
  });
});
