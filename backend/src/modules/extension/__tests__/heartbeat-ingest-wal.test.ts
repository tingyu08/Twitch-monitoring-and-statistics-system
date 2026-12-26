/**
 * AER（rescore-2 #60）：心跳 WAL append/復原/快照重寫。
 * 路徑由 setupTests 指到每 worker 暫存檔。
 */
import { appendFileSync, existsSync, readFileSync } from "fs";
import {
  appendHeartbeatWal,
  initHeartbeatWal,
  resetHeartbeatWalForTesting,
  rewriteHeartbeatWal,
} from "../heartbeat-ingest-wal";
import type { PendingHeartbeat } from "../heartbeat-ingest.types";

function pending(overrides: Partial<PendingHeartbeat> = {}): PendingHeartbeat {
  const now = new Date();
  return {
    dedupKey: "viewer-1:channel-1:2026-12-26T00:00:00.000Z:1800",
    viewerId: "viewer-1",
    channelId: "channel-1",
    heartbeatTimestamp: now,
    date: now,
    watchSeconds: 1800,
    lastWatchedAt: now,
    receivedAt: now,
    ...overrides,
  };
}

describe("heartbeat WAL (AER #60)", () => {
  beforeEach(() => {
    resetHeartbeatWalForTesting();
  });

  afterEach(() => {
    resetHeartbeatWalForTesting();
  });

  it("未 init 時 append 停用，不建檔", () => {
    appendHeartbeatWal(pending());
    expect(initHeartbeatWal()).toEqual([]);
  });

  it("append 後重新 init 可復原（模擬強制終止）", () => {
    expect(initHeartbeatWal()).toEqual([]);
    appendHeartbeatWal(pending());
    appendHeartbeatWal(pending({ dedupKey: "k2", viewerId: "viewer-2" }));
    // 模擬程序重啟：只清啟用旗標、不刪檔
    const walPath = process.env.HEARTBEAT_BUFFER_STATE_PATH!;
    const raw = readFileSync(walPath, "utf8");
    resetHeartbeatWalForTesting();
    appendFileSync(walPath, raw);
    const recovered = initHeartbeatWal();
    expect(recovered.map((p) => p.dedupKey).sort()).toEqual([
      "k2",
      "viewer-1:channel-1:2026-12-26T00:00:00.000Z:1800",
    ]);
    expect(recovered[0].receivedAt).toBeInstanceOf(Date);
  });

  it("壞行與超過 24 小時略過，不 throw", () => {
    initHeartbeatWal();
    const walPath = process.env.HEARTBEAT_BUFFER_STATE_PATH!;
    appendFileSync(walPath, "\n{broken json");
    appendFileSync(walPath, '\n{"dedupKey":"x","heartbeatTimestamp":"not-a-date"}');
    appendHeartbeatWal(
      pending({ dedupKey: "old", receivedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
    );
    appendHeartbeatWal(pending({ dedupKey: "fresh" }));
    const raw = readFileSync(walPath, "utf8");
    resetHeartbeatWalForTesting();
    appendFileSync(walPath, raw);
    expect(initHeartbeatWal().map((p) => p.dedupKey)).toEqual(["fresh"]);
  });

  it("快照重寫只保留傳入項目（flush 後壓縮）", () => {
    initHeartbeatWal();
    appendHeartbeatWal(pending({ dedupKey: "written" }));
    appendHeartbeatWal(pending({ dedupKey: "kept" }));
    rewriteHeartbeatWal([pending({ dedupKey: "kept" })]);
    const walPath = process.env.HEARTBEAT_BUFFER_STATE_PATH!;
    const raw = readFileSync(walPath, "utf8");
    expect(raw).toContain("kept");
    expect(raw).not.toContain("written");
    rewriteHeartbeatWal([]);
    expect(readFileSync(walPath, "utf8")).toBe("");
    expect(existsSync(walPath)).toBe(true);
  });

  it("重複 init 不重放", () => {
    initHeartbeatWal();
    appendHeartbeatWal(pending());
    expect(initHeartbeatWal()).toEqual([]);
  });
});
