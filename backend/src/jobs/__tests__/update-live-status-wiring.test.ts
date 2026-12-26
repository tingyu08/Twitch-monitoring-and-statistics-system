/**
 * AEC 拆分接線測試：facade（update-live-status.job）re-export 的每個
 * 公開 API 必須與職責子模組的 export 為同一 reference，避免拆分後
 * 出現兩份狀態（lastObservedLiveAt、MODULE_LOADED_AT_MS）或包裝漂移。
 */

jest.mock("../../db/prisma", () => ({
  prisma: { channel: { findMany: jest.fn(), groupBy: jest.fn(), updateMany: jest.fn() } },
  isConnectionReady: jest.fn(() => true),
  warmupConnection: jest.fn(async () => true),
}));

jest.mock("../../services/websocket.gateway", () => ({
  webSocketGateway: { broadcastStreamStatus: jest.fn() },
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

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

import * as facade from "../update-live-status.job";
import * as transitions from "../update-live-status-transitions";
import * as classify from "../update-live-status-classify";
import * as repository from "../update-live-status.repository";
import * as runner from "../update-live-status-runner";

describe("update-live-status wiring (AEC)", () => {
  it("facade export 清單恰為原公開 API，不外洩內部委派", () => {
    expect(Object.keys(facade).sort()).toEqual(
      [
        "MODULE_LOADED_AT_MS",
        "STREAM_OFFLINE_OBSERVATION_GAP_MS",
        "STREAM_ONLINE_STALE_MS",
        "affectsFollowedChannelsList",
        "buildChangedChannelUpdateQuery",
        "getApiBatchSize",
        "hasStreamMetadataChanged",
        "isHelixTransitionWithinGrace",
        "isStreamStartedBeforeModuleLoad",
        "mergeChannelUpdates",
        "resetLastObservedLiveAtForTests",
        "selectCheckUpdateCandidates",
        "shouldSuppressStaleOffline",
        "shouldSuppressStaleOnline",
        "startUpdateLiveStatusJob",
        "updateLiveStatusFn",
      ].sort()
    );
  });

  it("facade re-exports transitions API by identity", () => {
    expect(facade.MODULE_LOADED_AT_MS).toBe(transitions.MODULE_LOADED_AT_MS);
    expect(facade.STREAM_ONLINE_STALE_MS).toBe(transitions.STREAM_ONLINE_STALE_MS);
    expect(facade.STREAM_OFFLINE_OBSERVATION_GAP_MS).toBe(
      transitions.STREAM_OFFLINE_OBSERVATION_GAP_MS
    );
    expect(facade.isStreamStartedBeforeModuleLoad).toBe(
      transitions.isStreamStartedBeforeModuleLoad
    );
    expect(facade.shouldSuppressStaleOnline).toBe(transitions.shouldSuppressStaleOnline);
    expect(facade.shouldSuppressStaleOffline).toBe(transitions.shouldSuppressStaleOffline);
    expect(facade.resetLastObservedLiveAtForTests).toBe(
      transitions.resetLastObservedLiveAtForTests
    );
    expect(facade.isHelixTransitionWithinGrace).toBe(transitions.isHelixTransitionWithinGrace);
  });

  it("facade re-exports classify API by identity", () => {
    expect(facade.affectsFollowedChannelsList).toBe(classify.affectsFollowedChannelsList);
    expect(facade.hasStreamMetadataChanged).toBe(classify.hasStreamMetadataChanged);
    expect(facade.getApiBatchSize).toBe(classify.getApiBatchSize);
    expect(facade.selectCheckUpdateCandidates).toBe(classify.selectCheckUpdateCandidates);
  });

  it("facade re-exports repository API by identity", () => {
    expect(facade.mergeChannelUpdates).toBe(repository.mergeChannelUpdates);
    expect(facade.buildChangedChannelUpdateQuery).toBe(repository.buildChangedChannelUpdateQuery);
  });

  it("facade re-exports runner API by identity", () => {
    expect(facade.startUpdateLiveStatusJob).toBe(runner.startUpdateLiveStatusJob);
    expect(facade.updateLiveStatusFn).toBe(runner.updateLiveStatusFn);
  });

  it("reset via facade clears observation state read by suppression check", () => {
    const nowMs = Date.now();
    const preLoadStart = new Date(facade.MODULE_LOADED_AT_MS - 1000);
    transitions.recordObservedLive("ch-wiring", nowMs);
    // 剛觀察到在線：即使前一場在載入前開台，下播也不抑制
    expect(facade.shouldSuppressStaleOffline("ch-wiring", preLoadStart, nowMs)).toBe(false);
    facade.resetLastObservedLiveAtForTests();
    // 清除後走「未觀察+載入前開台」抑制路徑，證明 reset 清到同一份狀態
    expect(facade.shouldSuppressStaleOffline("ch-wiring", preLoadStart, nowMs)).toBe(true);
  });
});
