/**
 * 拆分接線測試：facade（stream-status.job）公開 API 不變、config
 * 常數實值不漂移、session 寫入確實經 write guard（拿掉 guard 會紅）。
 */

const mockTx = {
  channel: { updateMany: jest.fn(async () => ({ count: 1 })) },
  streamSession: {
    findFirst: jest.fn(async () => null),
    create: jest.fn(async () => ({ id: "s1" })),
    update: jest.fn(async () => ({ id: "s1" })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  streamMetric: { create: jest.fn(async () => ({})) },
};

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: { findMany: jest.fn(), findUnique: jest.fn() },
    streamSession: { findMany: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
    streamMetric: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (cb: (tx: typeof mockTx) => Promise<void>) => cb(mockTx)),
  },
}));

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: { getStreamsByUserIdsStrict: jest.fn() },
}));

jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: { stopListening: jest.fn(async () => undefined) },
}));

jest.mock("../../services/stream-session.service", () => ({
  METRIC_SAMPLE_MINUTES: 10,
  endStreamSession: jest.fn(async () => ({ ended: true, durationSeconds: 600 })),
  enqueueWatchTimeRecalcForSessionEnd: jest.fn(async () => undefined),
}));

jest.mock("../../services/watch-time-recalc-wakeup", () => ({
  wakePersistedWatchTimeTargets: jest.fn(),
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn(async (_k: string, op: () => Promise<unknown>) => op()),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {
    STREAM_SESSION_CREATE: "create-key",
    STREAM_SESSION_UPDATE: "update-key",
    STREAM_SESSION_END: "end-key",
  },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn(async () => 0) },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));

import * as facade from "../stream-status.job";
import * as config from "../stream-status-config";
import {
  createStreamSession,
  endStreamSessionJob,
  isDifferentStream,
  updateStreamSession,
} from "../stream-status-sessions";
import { emptyStreamStatusResult } from "../stream-status.types";
import { runWithWriteGuard } from "../../utils/job-write-guard";
import { enqueueWatchTimeRecalcForSessionEnd } from "../../services/stream-session.service";
import { wakePersistedWatchTimeTargets } from "../../services/watch-time-recalc-wakeup";

const guardMock = runWithWriteGuard as jest.Mock;

describe("stream-status wiring (AEG)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("facade export 清單恰為原公開 API", () => {
    expect(Object.keys(facade).sort()).toEqual(["StreamStatusJob", "streamStatusJob"]);
    expect(facade.streamStatusJob).toBeInstanceOf(facade.StreamStatusJob);
  });

  it("config 常數實值不漂移", () => {
    expect(config.STREAM_STATUS_CRON).toMatch(/^\d+ \*\/5 \* \* \* \*$/);
    expect(config.JOB_CIRCUIT_BREAKER_NAME).toBe("stream-status");
    expect(config.MAX_CHANNELS_PER_BATCH).toBe(100);
    expect(config.ACTIVE_SESSION_QUERY_CHUNK).toBe(500);
    expect(config.SAME_STREAM_STARTED_AT_TOLERANCE_MS).toBe(60_000);
    expect(config.JOB_TIMEOUT_MS).toBe(240_000);
    expect(config.JOB_STUCK_MS).toBe(270_000);
  });

  it("emptyStreamStatusResult 預設值不變", () => {
    expect(emptyStreamStatusResult()).toEqual({
      checked: 0,
      online: 0,
      offline: 0,
      newSessions: 0,
      reopenedSessions: 0,
      endedSessions: 0,
      skipped: 0,
      degraded: false,
    });
    expect(emptyStreamStatusResult(true).degraded).toBe(true);
  });

  it("isDifferentStream：合成 id 只比 startedAt、真實 id 不同即不同場", () => {
    const startedAt = new Date("2026-12-26T00:00:00Z");
    expect(
      isDifferentStream({ twitchStreamId: "123", startedAt }, { id: "channel:c1:x", startedAt })
    ).toBe(false);
    expect(isDifferentStream({ twitchStreamId: "123", startedAt }, { id: "456", startedAt })).toBe(
      true
    );
    expect(
      isDifferentStream(
        { twitchStreamId: "123", startedAt },
        { id: "123", startedAt: new Date(startedAt.getTime() + 61_000) }
      )
    ).toBe(true);
  });

  it("create/update/end 都經各自的 write guard key", async () => {
    const startedAt = new Date("2026-12-26T00:00:00Z");
    await createStreamSession(
      { id: "c1", channelName: "chan", streamerId: null },
      { id: "123", title: "t", gameName: "g", viewerCount: 10, startedAt }
    );
    await updateStreamSession(
      { id: "s1", peakViewers: 1, avgViewers: null, title: null, category: null },
      { title: "t2", gameName: "g", viewerCount: 20 },
      true
    );
    await endStreamSessionJob({ id: "s1", startedAt }, undefined, { id: "c1", streamerId: null });
    expect(guardMock.mock.calls.map((c) => c[0])).toEqual(["create-key", "update-key", "end-key"]);
    // 結束成功喚醒 watch-time 待辦補撈（AIZ）
    expect(wakePersistedWatchTimeTargets).toHaveBeenCalledTimes(1);
  });

  it("重開誤結束場次：清 endedAt 前補排重算待辦並喚醒補撈 (AIZ)", async () => {
    const startedAt = new Date("2026-12-26T00:00:00Z");
    (mockTx.streamSession.findFirst as jest.Mock).mockResolvedValueOnce({
      id: "s1",
      twitchStreamId: "123",
      peakViewers: 5,
      endedAt: new Date("2026-12-26T01:00:00Z"),
    });

    const outcome = await createStreamSession(
      { id: "c1", channelName: "chan", streamerId: null },
      { id: "123", title: "t", gameName: "g", viewerCount: 10, startedAt }
    );

    expect(outcome).toBe("reopened");
    expect(enqueueWatchTimeRecalcForSessionEnd).toHaveBeenCalledWith(mockTx, ["s1"]);
    expect(wakePersistedWatchTimeTargets).toHaveBeenCalledTimes(1);
  });
});
