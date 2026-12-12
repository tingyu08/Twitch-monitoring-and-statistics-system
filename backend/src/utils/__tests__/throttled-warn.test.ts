// 第 6 輪審查 DJ N2：同類 WARN 每個時間窗一筆，下次記錄帶抑制計數。

jest.mock("../logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { logger } from "../logger";
import { createThrottledWarn } from "../throttled-warn";

describe("createThrottledWarn", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("logs the first occurrence, suppresses within the window, then reports the count", () => {
    let now = 1_000;
    const warn = createThrottledWarn("Cat", "Thing failed", 60_000, () => now);
    const err = new Error("boom");

    warn(err);
    warn(err);
    warn(err);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Cat", "Thing failed", err);

    now += 59_999;
    warn(err);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    now += 1;
    warn(err);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(
      "Cat",
      "Thing failed (suppressed 3 similar warnings)",
      err
    );

    // 計數在記錄後歸零
    now += 60_000;
    warn(err);
    expect(logger.warn).toHaveBeenLastCalledWith("Cat", "Thing failed", err);
  });

  it("keeps separate state per instance", () => {
    const now = 0;
    const a = createThrottledWarn("Cat", "A", 60_000, () => now);
    const b = createThrottledWarn("Cat", "B", 60_000, () => now);
    a(null);
    b(null);
    a(null);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
