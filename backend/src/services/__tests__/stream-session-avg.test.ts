jest.mock("../../db/prisma", () => ({
  prisma: {
    streamMetric: { aggregate: jest.fn() },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { computeFinalAvgViewers, finalAvgViewersData } from "../stream-session-avg";

// 第 6 輪審查 BM：session 結束時用 stream_metrics 真平均取代 EMA 近似
describe("stream-session-avg", () => {
  const aggregate = prisma.streamMetric.aggregate as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns the rounded AVG(viewerCount) of the session's metrics", async () => {
    aggregate.mockResolvedValue({ _avg: { viewerCount: 123.6 } });

    await expect(computeFinalAvgViewers("s1")).resolves.toBe(124);
    expect(aggregate).toHaveBeenCalledWith({
      where: { streamSessionId: "s1" },
      _avg: { viewerCount: true },
    });
  });

  it("returns null when the session has no metrics", async () => {
    aggregate.mockResolvedValue({ _avg: { viewerCount: null } });

    await expect(computeFinalAvgViewers("s1")).resolves.toBeNull();
  });

  it("returns null and warns instead of throwing when the query fails", async () => {
    aggregate.mockRejectedValue(new Error("db down"));

    await expect(computeFinalAvgViewers("s1")).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("finalAvgViewersData only sets avgViewers when an average exists", () => {
    expect(finalAvgViewersData(42)).toEqual({ avgViewers: 42 });
    expect(finalAvgViewersData(0)).toEqual({ avgViewers: 0 });
    expect(finalAvgViewersData(null)).toEqual({});
  });
});
