// 第 6 輪審查 BM：Twurple EventSub 下播路徑也要用 stream_metrics 真平均寫回
// avgViewers。EVENTSUB_WRITES_SESSION 在模組載入時決定，需要 authority 不是 "job"，
// 所以獨立成一個測試檔。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    channel: { findUnique: jest.fn(), update: jest.fn() },
    streamSession: { findFirst: jest.fn(), update: jest.fn() },
    streamMetric: { aggregate: jest.fn() },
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
  webSocketGateway: { broadcastStreamStatus: jest.fn() },
}));

jest.mock("../../jobs/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => Promise<unknown>) => fn()),
}));

jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn(() => "eventsub"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: { STREAM_SESSION_END: "end" },
  CacheTags: { REVENUE_BITS_AGG: "revenue:bits-agg" },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

import { twurpleEventSubService } from "../twurple-eventsub.service";
import { prisma } from "../../db/prisma";

const service = twurpleEventSubService as unknown as {
  handleStreamOffline: (twitchChannelId: string) => Promise<void>;
};
const db = prisma as unknown as {
  $transaction: jest.Mock;
  channel: { findUnique: jest.Mock; update: jest.Mock };
  streamSession: { findFirst: jest.Mock; update: jest.Mock };
  streamMetric: { aggregate: jest.Mock };
};

describe("TwurpleEventSubService handleStreamOffline avgViewers (BM N3)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo" });
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });
    db.streamSession.update.mockImplementation((args: unknown) => args);
    db.channel.update.mockImplementation((args: unknown) => args);
    db.$transaction.mockResolvedValue([]);
  });

  it("writes the true metrics average when ending the session", async () => {
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: 42.2 } });

    await service.handleStreamOffline("t1");

    expect(db.streamMetric.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { streamSessionId: "s1" } })
    );
    expect(db.streamSession.update).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: {
        endedAt: expect.any(Date),
        durationSeconds: expect.any(Number),
        avgViewers: 42,
      },
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing avgViewers when the session has no metrics", async () => {
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: null } });

    await service.handleStreamOffline("t1");

    expect(db.streamSession.update).toHaveBeenCalledTimes(1);
    expect(db.streamSession.update.mock.calls[0][0].data).not.toHaveProperty("avgViewers");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
});
