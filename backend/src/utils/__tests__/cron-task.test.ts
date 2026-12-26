import type { ScheduledTask } from "node-cron";

jest.mock("../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "../logger";
import { awaitCronJitter, stopCronTask } from "../cron-task";

// XZ：鎖定 stopCronTask 承諾（XJ 抽出、XZ 起 sync-user-follows 亦用）：
// stop/destroy 同步依序呼叫、Promise reject 只記 warn 不外漏、
// 同步 throw 照舊往外拋且不呼叫 destroy。
describe("stopCronTask", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("先 stop 後 destroy 同步呼叫，null/undefined 直接跳過", () => {
    const stop = jest.fn();
    const destroy = jest.fn();
    stopCronTask({ stop, destroy } as unknown as ScheduledTask);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(destroy.mock.invocationCallOrder[0]);

    expect(() => stopCronTask(null)).not.toThrow();
    expect(() => stopCronTask(undefined)).not.toThrow();
  });

  it("stop 回傳 Promise reject 時記 warn，不外漏成 unhandledRejection", async () => {
    const error = new Error("stop failed");
    const stop = jest.fn().mockRejectedValue(error);
    const destroy = jest.fn();
    stopCronTask({ stop, destroy } as unknown as ScheduledTask);
    expect(destroy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(logger.warn).toHaveBeenCalledWith("Jobs", "停止 cron 任務失敗", error);
  });

  it("stop 同步 throw 時往外拋，且不呼叫 destroy", () => {
    const stop = jest.fn(() => {
      throw new Error("sync boom");
    });
    const destroy = jest.fn();
    expect(() => stopCronTask({ stop, destroy } as unknown as ScheduledTask)).toThrow("sync boom");
    expect(destroy).not.toHaveBeenCalled();
  });
});

// AED/AEM（rescore-2 #5）：鎖定抖動分布與關閉語意（原 7 處 inline 版相同）。
describe("awaitCronJitter", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("maxMs<=0 或抽到 0 時不睡", async () => {
    const timeoutSpy = jest.spyOn(global, "setTimeout");
    jest.spyOn(Math, "random").mockReturnValue(0);
    await awaitCronJitter(0);
    await awaitCronJitter(-5);
    await awaitCronJitter(3000);
    expect(timeoutSpy).not.toHaveBeenCalled();
  });

  it("睡 floor(random * maxMs) 毫秒", async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0.999);
    const promise = awaitCronJitter(3000);
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(2996);
    let done = false;
    void promise.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    jest.advanceTimersByTime(1);
    await promise;
    expect(done).toBe(true);
  });
});
