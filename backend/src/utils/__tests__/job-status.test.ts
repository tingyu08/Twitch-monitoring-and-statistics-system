/**
 * Tests for job-status（第 6 輪審查 VU / ERR-2）
 * 背景 job 失敗不可算成功；health detailed 依此顯示。
 */

import { getJobStatusSnapshot, recordJobRun, resetJobStatusForTests } from "../job-status";

describe("job-status", () => {
  beforeEach(() => {
    resetJobStatusForTests();
  });

  it("reports expected jobs as unknown before first run", () => {
    const snapshot = getJobStatusSnapshot();
    const names = snapshot.map((j) => j.jobName);
    // WV：13 個主要 job 全接上，expected 清單精確鎖定
    expect(names).toEqual([
      "aggregate-daily-messages",
      "auto-join-live-channels",
      "channel-stats-sync",
      "cleanup-extension-heartbeat-dedup",
      "data-retention",
      "stream-status",
      "sync-subscriptions",
      "sync-user-follows",
      "sync-videos",
      "update-lifetime-stats",
      "update-live-status",
      "validate-tokens",
      "watch-time-reconciliation",
    ]);
    for (const entry of snapshot) {
      expect(entry.lastOutcome).toBe("unknown");
      expect(entry.lastRunAt).toBeNull();
      expect(entry.lastSuccessAt).toBeNull();
    }
  });

  it("records success and sets lastSuccessAt", () => {
    const outcome = recordJobRun("sync-videos", { succeeded: 3, failed: 0 });
    expect(outcome).toBe("success");
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastOutcome).toBe("success");
    expect(entry?.lastSucceeded).toBe(3);
    expect(entry?.lastSuccessAt).not.toBeNull();
    expect(entry?.consecutiveUnsuccessfulRuns).toBe(0);
  });

  it("all failed is failure, not success (Twitch 全掛不可假成功)", () => {
    const outcome = recordJobRun("channel-stats-sync", { succeeded: 0, failed: 5 });
    expect(outcome).toBe("failure");
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "channel-stats-sync");
    expect(entry?.lastOutcome).toBe("failure");
    expect(entry?.lastSuccessAt).toBeNull();
    expect(entry?.consecutiveUnsuccessfulRuns).toBe(1);
  });

  it("partial failure / skipped / incomplete is partial", () => {
    expect(recordJobRun("sync-videos", { succeeded: 2, failed: 1 })).toBe("partial");
    expect(recordJobRun("sync-videos", { succeeded: 0, failed: 0, skipped: 4 })).toBe("partial");
    expect(recordJobRun("sync-videos", { succeeded: 2, failed: 0, incomplete: true })).toBe(
      "partial"
    );
  });

  it("notFound alone does not downgrade outcome", () => {
    expect(recordJobRun("channel-stats-sync", { succeeded: 2, failed: 0, notFound: 1 })).toBe(
      "success"
    );
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "channel-stats-sync");
    expect(entry?.lastNotFound).toBe(1);
  });

  it("empty run is success (no channels to sync)", () => {
    expect(recordJobRun("channel-stats-sync", { succeeded: 0, failed: 0 })).toBe("success");
  });

  it("keeps lastSuccessAt across later failures and counts consecutive unsuccessful", () => {
    recordJobRun("sync-videos", { succeeded: 1, failed: 0 });
    const successAt = getJobStatusSnapshot().find(
      (j) => j.jobName === "sync-videos"
    )?.lastSuccessAt;
    recordJobRun("sync-videos", { succeeded: 0, failed: 1 });
    recordJobRun("sync-videos", { succeeded: 1, failed: 1 });
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastSuccessAt).toBe(successAt);
    expect(entry?.consecutiveUnsuccessfulRuns).toBe(2);
    recordJobRun("sync-videos", { succeeded: 1, failed: 0 });
    expect(
      getJobStatusSnapshot().find((j) => j.jobName === "sync-videos")?.consecutiveUnsuccessfulRuns
    ).toBe(0);
  });

  it("stores only error name/code/statusCode, never the message", () => {
    const error = Object.assign(new Error("connect to db.internal:5432 failed, secret=abc"), {
      code: "P1001",
      statusCode: 503,
    });
    recordJobRun("sync-videos", { succeeded: 0, failed: 1, error });
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastError).toEqual({ name: "Error", code: "P1001", statusCode: 503 });
    expect(JSON.stringify(entry)).not.toContain("db.internal");
    expect(JSON.stringify(entry)).not.toContain("secret");
  });

  it("clears lastError on a successful run but keeps it on partial without error", () => {
    recordJobRun("sync-videos", { succeeded: 0, failed: 1, error: new Error("boom") });
    recordJobRun("sync-videos", { succeeded: 1, failed: 1 });
    expect(getJobStatusSnapshot().find((j) => j.jobName === "sync-videos")?.lastError).toEqual({
      name: "Error",
    });
    recordJobRun("sync-videos", { succeeded: 1, failed: 0 });
    expect(getJobStatusSnapshot().find((j) => j.jobName === "sync-videos")?.lastError).toBeNull();
  });

  it("rejects unsafe error name/code tokens", () => {
    const error = { name: "Evil\nName", code: "x".repeat(200) };
    recordJobRun("sync-videos", { succeeded: 0, failed: 1, error });
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastError).toEqual({ name: "Error" });
  });
});
