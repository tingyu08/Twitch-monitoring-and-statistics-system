import { twurpleEventSubService } from "../twurple-eventsub.service";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { cacheManager } from "../../utils/cache-manager";

jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    streamer: { findFirst: jest.fn() },
    cheerEvent: { create: jest.fn() },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// 直通，不重試：寫入失敗要立即拋出，測試只驗證 flush 本身的加回/丟棄邏輯。
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: (operation: () => Promise<unknown>) => operation(),
}));

jest.mock("../../utils/dynamic-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleEventSub: jest.fn(),
}));

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {},
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: {},
}));

jest.mock("../../jobs/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn(() => "job"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {},
  CacheTags: { REVENUE_BITS_AGG: "revenue:bits-agg" },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const service = twurpleEventSubService as any;
const log = logger as unknown as {
  warn: jest.Mock;
  error: jest.Mock;
};
const raw = prisma as unknown as { $executeRaw: jest.Mock };
const cache = cacheManager as unknown as { invalidateTag: jest.Mock };

function seedCheer(
  streamerId = "streamer-1",
  date = "2026-02-26",
  totalBits = 100,
  eventCount = 1
): void {
  service.cheerDailyAggBuffer.set(`${streamerId}:${date}`, {
    streamerId,
    date,
    totalBits,
    eventCount,
    failedBits: 0,
    failedEvents: 0,
    failedAttempts: 0,
  });
}

describe("TwurpleEventSubService flushCheerDailyAggBuffer (#15)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.cheerDailyAggBuffer.clear();
    service.cheerDailyAggFlushing = false;
    service.cheerDailyAggReady = false;
    service.cheerDailyAggInitPromise = null;
    if (service.cheerDailyAggFlushTimer) {
      clearTimeout(service.cheerDailyAggFlushTimer);
      service.cheerDailyAggFlushTimer = null;
    }
  });

  afterEach(() => {
    if (service.cheerDailyAggFlushTimer) {
      clearTimeout(service.cheerDailyAggFlushTimer);
      service.cheerDailyAggFlushTimer = null;
    }
  });

  it("writes the batch and clears the buffer on success", async () => {
    seedCheer();
    raw.$executeRaw.mockResolvedValue(1);

    await service.flushCheerDailyAggBuffer();

    expect(raw.$executeRaw).toHaveBeenCalledTimes(1);
    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });

  it("does not add back items when ensureCheerDailyAggTable fails", async () => {
    // init 在取走之前就失敗：什麼都沒取走，所以 catch 不該加回任何東西。
    seedCheer();
    service.cheerDailyAggInitPromise = Promise.reject(new Error("init down"));

    await service.flushCheerDailyAggBuffer();

    expect(raw.$executeRaw).not.toHaveBeenCalled();
    // 原本的項目還在 buffer 裡（只出現一次，不是被加回兩次）
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    expect(item).toEqual(
      expect.objectContaining({ totalBits: 100, eventCount: 1, failedAttempts: 0 })
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("merges cheers arriving during a failed flush into the retried item", async () => {
    seedCheer();
    raw.$executeRaw.mockImplementation(async () => {
      // 寫入期間進來的新 cheer：buffer 裡是新的項目，失敗後要和取走的合併
      await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T12:00:00.000Z", 50);
      throw new Error("insert failed");
    });

    await service.flushCheerDailyAggBuffer();

    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    // 第 2 輪審查 M4：寫入期間進來的新 cheer 只加在 live（50 bits / 1 件），
    // 取走的舊項目（100 bits / 1 件）搬進 failed；新 cheer 不繼承 failedAttempts。
    expect(item).toEqual(
      expect.objectContaining({
        totalBits: 50,
        eventCount: 1,
        failedBits: 100,
        failedEvents: 1,
        failedAttempts: 1,
      })
    );
  });

  it("writes live + failed totals together on the next flush (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValueOnce(new Error("insert failed"));
    await service.flushCheerDailyAggBuffer();
    // 失敗後 buffer 只剩 failed 部分（100 bits）；再進一筆新 cheer（50 bits）
    await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T13:00:00.000Z", 50);
    raw.$executeRaw.mockResolvedValue(1);

    await service.flushCheerDailyAggBuffer();

    // 下次 flush 寫入 live + failed 的總和（150 bits / 2 件）
    const lastCall = raw.$executeRaw.mock.calls[raw.$executeRaw.mock.calls.length - 1];
    expect(JSON.stringify(lastCall[0])).toContain("150");
    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });

  it("drops items after the max consecutive failures and logs an error", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));

    await service.flushCheerDailyAggBuffer(); // 失敗 1 次：加回
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    await service.flushCheerDailyAggBuffer(); // 失敗 2 次：加回
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    await service.flushCheerDailyAggBuffer(); // 失敗 3 次：丟棄 + error

    expect(service.cheerDailyAggBuffer.size).toBe(0);
    expect(log.error).toHaveBeenCalledWith(
      "TwurpleEventSub",
      expect.stringContaining("連續 3 次寫入失敗"),
      expect.anything()
    );
    expect(log.error).toHaveBeenCalledWith(
      "TwurpleEventSub",
      expect.stringContaining("streamer=streamer-1"),
      expect.anything()
    );
    // 第 2 輪審查 M4：丟棄時失效 REVENUE_BITS_AGG，讓下次檢視從 cheer_events 重建。
    expect(cache.invalidateTag).toHaveBeenCalledWith("revenue:bits-agg");
  });

  it("drops only the failed portion and keeps live cheers (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));
    await service.flushCheerDailyAggBuffer(); // 失敗 1 次：failed=100
    await service.flushCheerDailyAggBuffer(); // 失敗 2 次：failed=100
    // 第 3 次 flush 期間進來的新 cheer（live 50 bits）不受丟棄影響
    raw.$executeRaw.mockImplementation(async () => {
      await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T14:00:00.000Z", 50);
      throw new Error("insert failed");
    });
    await service.flushCheerDailyAggBuffer(); // 失敗 3 次：只丟 failed 部分

    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    expect(item).toEqual(
      expect.objectContaining({
        totalBits: 50,
        eventCount: 1,
        failedBits: 0,
        failedEvents: 0,
        failedAttempts: 0,
      })
    );
    expect(cache.invalidateTag).toHaveBeenCalledTimes(1);
  });

  it("invalidates the tag only once when several keys are dropped in one flush (M4)", async () => {
    seedCheer("streamer-1", "2026-02-26", 100, 1);
    seedCheer("streamer-2", "2026-02-26", 200, 2);
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));

    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();

    expect(service.cheerDailyAggBuffer.size).toBe(0);
    expect(cache.invalidateTag).toHaveBeenCalledTimes(1);
    expect(cache.invalidateTag).toHaveBeenCalledWith("revenue:bits-agg");
  });

  it("does not throw when invalidateTag fails (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));
    cache.invalidateTag.mockRejectedValueOnce(new Error("redis down"));

    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();
    await expect(service.flushCheerDailyAggBuffer()).resolves.toBeUndefined();

    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });
});

// 第 6 輪審查 CU：cheer 成功記錄不得以 info 帶出觀眾名稱與頻道
describe("TwurpleEventSubService handleChannelCheer logging (CU)", () => {
  const db = prisma as unknown as {
    streamer: { findFirst: jest.Mock };
    cheerEvent: { create: jest.Mock };
  };
  const logMock = logger as unknown as Record<"info" | "warn" | "error" | "debug", jest.Mock>;

  beforeEach(() => {
    jest.clearAllMocks();
    db.streamer.findFirst.mockResolvedValue({ id: "streamer-1" });
    db.cheerEvent.create.mockResolvedValue({ id: "cheer-1" });
    jest.spyOn(service, "incrementCheerDailyAgg").mockResolvedValue(undefined);
  });

  afterEach(() => {
    (service.incrementCheerDailyAgg as jest.Mock).mockRestore();
  });

  it("logs only bits at debug, without viewer or channel names", async () => {
    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 300,
      isAnonymous: false,
    });

    expect(db.cheerEvent.create).toHaveBeenCalled();
    expect(logMock.debug).toHaveBeenCalledWith("TwurpleEventSub", "Saved cheer event: 300 bits");
    const allArgs = [
      ...logMock.info.mock.calls,
      ...logMock.warn.mock.calls,
      ...logMock.error.mock.calls,
      ...logMock.debug.mock.calls,
    ].flat();
    expect(allArgs.some((arg) => /SecretViewer|SomeStreamer/.test(String(arg)))).toBe(false);
  });
});
