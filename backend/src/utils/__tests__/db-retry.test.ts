/**
 * db-retry 單元測試
 *
 * 測試範圍：
 * - retryDatabaseOperation：成功、重試、指數退避、不可重試錯誤、自訂 shouldRetry
 */

jest.mock("../logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { retryDatabaseOperation } from "../db-retry";
import { logger } from "../logger";

describe("retryDatabaseOperation", () => {
  let randomSpy: jest.SpyInstance<number, []>;

  beforeEach(() => {
    randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    randomSpy.mockRestore();
  });

  it("should return result on first success", async () => {
    const op = jest.fn().mockResolvedValue("ok");
    const result = await retryDatabaseOperation(op);
    expect(result).toBe("ok");
    expect(op).toHaveBeenCalledTimes(1);
  });

  it("should retry on retryable error and succeed", async () => {
    const op = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Can't reach database server"), { code: "P1001" })
      )
      .mockResolvedValue("recovered");

    const promise = retryDatabaseOperation(op, {
      initialDelayMs: 100,
      maxRetries: 3,
    });

    // Flush the first retry delay
    await jest.advanceTimersByTimeAsync(100);

    const result = await promise;
    expect(result).toBe("recovered");
    expect(op).toHaveBeenCalledTimes(2);
  });

  it("should throw after exhausting all retries", async () => {
    jest.useRealTimers();
    const error = Object.assign(new Error("Server has closed the connection."), { code: "P1017" });
    const op = jest.fn().mockRejectedValue(error);

    await expect(
      retryDatabaseOperation(op, {
        maxRetries: 2,
        initialDelayMs: 10,
        maxDelayMs: 20,
      })
    ).rejects.toThrow("Server has closed the connection.");

    expect(op).toHaveBeenCalledTimes(3); // initial + 2 retries
    jest.useFakeTimers();
  });

  // 第 6 輪審查 IN（IL）：silent 時不打內建 warn
  it("silent option suppresses built-in warn on final failure", async () => {
    const error = Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    const op = jest.fn().mockRejectedValue(error);
    (logger.warn as jest.Mock).mockClear();

    const promise = retryDatabaseOperation(op, {
      maxRetries: 1,
      initialDelayMs: 10,
      silent: true,
    });
    const assertion = expect(promise).rejects.toThrow("Can't reach database server");
    await jest.advanceTimersByTimeAsync(1000);
    await assertion;

    expect(op).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should not retry non-retryable errors", async () => {
    const error = new Error("unique constraint violation");
    const op = jest.fn().mockRejectedValue(error);

    await expect(retryDatabaseOperation(op, { maxRetries: 3 })).rejects.toThrow(
      "unique constraint violation"
    );

    expect(op).toHaveBeenCalledTimes(1);
  });

  it("should apply exponential backoff with cap", async () => {
    const op = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Operation has timed out"), { code: "P1008" }))
      .mockRejectedValueOnce(Object.assign(new Error("Operation has timed out"), { code: "P1008" }))
      .mockRejectedValueOnce(Object.assign(new Error("Operation has timed out"), { code: "P1008" }))
      .mockResolvedValue("done");

    const promise = retryDatabaseOperation(op, {
      maxRetries: 3,
      initialDelayMs: 100,
      backoffMultiplier: 2,
      maxDelayMs: 300,
    });

    // 1st retry: 100ms
    await jest.advanceTimersByTimeAsync(100);
    // 2nd retry: min(200, 300) = 200ms
    await jest.advanceTimersByTimeAsync(200);
    // 3rd retry: min(400, 300) = 300ms (capped)
    await jest.advanceTimersByTimeAsync(300);

    const result = await promise;
    expect(result).toBe("done");
    expect(op).toHaveBeenCalledTimes(4);
  });

  it("should retry known retryable error patterns", async () => {
    // 第 6 輪審查 HQ：以 error.code 分類（adapter-pg 改寫的 P1xxx）
    const retryableMessages = [
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "fetch failed",
      "socket hang up",
      "Can't reach database server at localhost:5432",
      "Server has closed the connection.",
    ];

    for (const msg of retryableMessages) {
      const op = jest.fn().mockRejectedValueOnce(new Error(msg)).mockResolvedValue("ok");

      const promise = retryDatabaseOperation(op, {
        maxRetries: 1,
        initialDelayMs: 10,
      });
      await jest.advanceTimersByTimeAsync(10);

      const result = await promise;
      expect(result).toBe("ok");
      expect(op).toHaveBeenCalledTimes(2);
    }
  });

  it("should support custom shouldRetry function", async () => {
    const customRetry = (err: unknown) =>
      err instanceof Error && err.message.includes("CUSTOM_RETRYABLE");

    const op = jest
      .fn()
      .mockRejectedValueOnce(new Error("CUSTOM_RETRYABLE"))
      .mockResolvedValue("ok");

    const promise = retryDatabaseOperation(op, {
      maxRetries: 2,
      initialDelayMs: 50,
      shouldRetry: customRetry,
    });

    await jest.advanceTimersByTimeAsync(50);

    const result = await promise;
    expect(result).toBe("ok");
    expect(op).toHaveBeenCalledTimes(2);
  });

  it("should not retry non-Error thrown values by default", async () => {
    const op = jest.fn().mockRejectedValue("string error");

    await expect(retryDatabaseOperation(op, { maxRetries: 3 })).rejects.toBe("string error");

    expect(op).toHaveBeenCalledTimes(1);
  });

  // 第 6 輪審查 VW：onRetry 在每次確定重試、sleep 前呼叫，最後一次失敗不呼叫
  it("calls onRetry with attempt and delay, not on final failure", async () => {
    const onRetry = jest.fn();
    const error = Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    const op = jest.fn().mockRejectedValue(error);

    const promise = retryDatabaseOperation(op, {
      maxRetries: 2,
      initialDelayMs: 100,
      backoffMultiplier: 2,
      jitterMs: 0,
      silent: true,
      onRetry,
    });
    const assertion = expect(promise).rejects.toThrow("Can't reach database server");
    await jest.advanceTimersByTimeAsync(1000);
    await assertion;

    expect(op).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenNthCalledWith(1, error, 1, 100);
    expect(onRetry).toHaveBeenNthCalledWith(2, error, 2, 200);
  });
});
