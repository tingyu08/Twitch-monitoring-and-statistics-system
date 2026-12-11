jest.mock("../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "../logger";
import { createThrottledBullMQErrorHandler } from "../bullmq-error-logger";

// 第 6 輪審查 CF：BullMQ error 事件節流（同類錯誤每分鐘一次）
describe("createThrottledBullMQErrorHandler", () => {
  const errorMock = logger.error as jest.Mock;

  beforeEach(() => {
    errorMock.mockClear();
  });

  it("logs the first error and suppresses identical errors within the interval", () => {
    let t = 0;
    const handler = createThrottledBullMQErrorHandler("Scope", "Worker", 60_000, () => t);

    handler(new Error("ECONNREFUSED"));
    t = 10_000;
    handler(new Error("ECONNREFUSED"));
    t = 59_999;
    handler(new Error("ECONNREFUSED"));

    expect(errorMock).toHaveBeenCalledTimes(1);
    expect(errorMock).toHaveBeenCalledWith("Scope", "BullMQ Worker error", expect.any(Error));
  });

  it("logs again after the interval with suppressed count", () => {
    let t = 0;
    const handler = createThrottledBullMQErrorHandler("Scope", "Queue", 60_000, () => t);

    handler(new Error("ECONNREFUSED"));
    handler(new Error("ECONNREFUSED"));
    handler(new Error("ECONNREFUSED"));
    t = 60_000;
    handler(new Error("ECONNREFUSED"));

    expect(errorMock).toHaveBeenCalledTimes(2);
    expect(errorMock).toHaveBeenLastCalledWith(
      "Scope",
      "BullMQ Queue error (suppressed 2 similar errors)",
      expect.any(Error)
    );
  });

  it("throttles different error messages independently", () => {
    const handler = createThrottledBullMQErrorHandler("Scope", "Worker", 60_000, () => 0);

    handler(new Error("ECONNREFUSED"));
    handler(new Error("ETIMEDOUT"));
    handler("plain string error");
    handler(new Error("ETIMEDOUT"));

    expect(errorMock).toHaveBeenCalledTimes(3);
  });

  it("keeps tracked keys bounded", () => {
    const handler = createThrottledBullMQErrorHandler("Scope", "Worker", 60_000, () => 0);

    for (let i = 0; i < 101; i += 1) handler(new Error(`err-${i}`));
    // 超過上限時清空重記，先前的訊息不再被節流
    handler(new Error("err-0"));

    expect(errorMock).toHaveBeenCalledTimes(102);
  });
});
