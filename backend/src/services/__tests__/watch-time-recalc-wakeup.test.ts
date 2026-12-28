/**
 * watch-time 待辦喚醒註冊表（AIZ）：場次結束/重開路徑經此喚醒
 * 記憶體佇列補撈，不直接 import viewer-message.repository。
 */

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe("watch-time-recalc-wakeup (AIZ)", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it("未註冊時不 throw、只 warn 一次（待辦留待下次補撈）", async () => {
    const { wakePersistedWatchTimeTargets } = await import("../watch-time-recalc-wakeup");
    const { logger } = jest.requireMock("../../utils/logger") as {
      logger: { warn: jest.Mock };
    };

    wakePersistedWatchTimeTargets();
    wakePersistedWatchTimeTargets();

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("註冊後喚醒呼叫註冊函式，重複註冊以最後一次為準", async () => {
    const { registerWatchTimeRecalcWakeup, wakePersistedWatchTimeTargets } =
      await import("../watch-time-recalc-wakeup");
    const first = jest.fn();
    const second = jest.fn();

    registerWatchTimeRecalcWakeup(first);
    wakePersistedWatchTimeTargets();
    registerWatchTimeRecalcWakeup(second);
    wakePersistedWatchTimeTargets();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
