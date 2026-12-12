// 第 6 輪審查 DJ N2：Redis 故障期間每個請求都會 fallback，WARN 要節流成每分鐘一筆。

jest.mock("rate-limit-redis", () => ({
  RedisStore: jest.fn().mockImplementation(() => ({
    init: jest.fn(),
    increment: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    decrement: jest.fn(),
    resetKey: jest.fn(),
  })),
}));

jest.mock("../redis-client", () => ({
  getRedisClient: jest.fn(() => ({ call: jest.fn() })),
}));

jest.mock("../logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import type { Options } from "express-rate-limit";

import { logger } from "../logger";
import { createRateLimitStore } from "../rate-limit-store";

describe("LazyRateLimitStore Redis failure logging (DJ N2)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("falls back to memory and logs one throttled WARN per minute", async () => {
    const store = createRateLimitStore("rl:test:");
    store.init?.({ windowMs: 60_000 } as Options);

    for (let i = 1; i <= 10; i++) {
      const res = await store.increment("ip-1");
      expect(res.totalHits).toBe(i);
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "RateLimit",
      "Redis store 失敗，退回記憶體計數 (rl:test:)",
      expect.any(Error)
    );

    jest.advanceTimersByTime(60_000);
    await store.increment("ip-1");
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(
      "RateLimit",
      "Redis store 失敗，退回記憶體計數 (rl:test:) (suppressed 9 similar warnings)",
      expect.any(Error)
    );
  });
});
