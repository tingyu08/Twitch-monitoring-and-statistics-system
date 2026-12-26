import {
  AlertDispatcher,
  WebhookAlertChannel,
  evaluateAlertSignals,
  queueAlerts,
  type Alert,
} from "../alerting.service";
import type { JobStatusEntry } from "../../utils/job-status";

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

function job(partial: Partial<JobStatusEntry>): JobStatusEntry {
  return {
    jobName: "sync-user-follows",
    lastOutcome: "partial",
    lastRunAt: "2026-12-26T00:00:00.000Z",
    lastSuccessAt: null,
    lastSucceeded: 10,
    lastFailed: 0,
    lastSkipped: 0,
    lastNotFound: 0,
    consecutiveUnsuccessfulRuns: 5,
    consecutiveFailedRuns: 0,
    lastError: null,
    ...partial,
  };
}

describe("alerting", () => {
  it("only-truncated partial does not alert; consecutive failed>0 does", () => {
    expect(
      evaluateAlertSignals(
        { jobs: [job({})], queueAlertMessages: [] },
        { jobConsecutiveFailures: 3 }
      )
    ).toEqual([]);
    const alerts = evaluateAlertSignals(
      { jobs: [job({ consecutiveFailedRuns: 3, lastFailed: 2 })], queueAlertMessages: [] },
      { jobConsecutiveFailures: 3 }
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.key).toBe("job-failing:sync-user-follows");
  });

  it("daily job alerts at 1 consecutive failure; JOB_STUCK is critical immediately", () => {
    const alerts = evaluateAlertSignals(
      {
        jobs: [
          job({ jobName: "data-retention", consecutiveFailedRuns: 1, lastFailed: 1 }),
          job({ jobName: "stream-status", lastError: { name: "Error", code: "JOB_STUCK" } }),
        ],
        queueAlertMessages: ["Revenue queue waiting oldest > 120s"],
      },
      { jobConsecutiveFailures: 3 }
    );
    expect(alerts.map((a) => a.key)).toEqual([
      "job-failing:data-retention",
      "job-stuck:stream-status",
      "queue:Revenue queue waiting oldest > 120s",
    ]);
    expect(alerts[1]!.severity).toBe("critical");
  });

  it("update-lifetime-stats 與 sync-subscriptions-worker 每日 job 一次失敗即告警", () => {
    for (const jobName of ["update-lifetime-stats", "sync-subscriptions-worker"]) {
      const alerts = evaluateAlertSignals(
        {
          jobs: [job({ jobName, consecutiveFailedRuns: 1, lastFailed: 1 })],
          queueAlertMessages: [],
        },
        { jobConsecutiveFailures: 3 }
      );
      expect(alerts.map((a) => a.key)).toEqual([`job-failing:${jobName}`]);
    }
  });

  it("sync-subscriptions 有補跑，維持門檻：1 次不報、3 次才報", () => {
    const one = evaluateAlertSignals(
      {
        jobs: [job({ jobName: "sync-subscriptions", consecutiveFailedRuns: 1, lastFailed: 1 })],
        queueAlertMessages: [],
      },
      { jobConsecutiveFailures: 3 }
    );
    expect(one).toEqual([]);
    const three = evaluateAlertSignals(
      {
        jobs: [job({ jobName: "sync-subscriptions", consecutiveFailedRuns: 3, lastFailed: 1 })],
        queueAlertMessages: [],
      },
      { jobConsecutiveFailures: 3 }
    );
    expect(three.map((a) => a.key)).toEqual(["job-failing:sync-subscriptions"]);
  });

  it("queueAlerts keeps performance-route thresholds and unavailable signal", () => {
    expect(queueAlerts("Revenue", null, 120000, 180000, 5)).toEqual([
      "Revenue queue stats unavailable",
    ]);
    expect(
      queueAlerts(
        "Export",
        { oldestWaitingMs: 300001, failedRatioPercent: 11, failed: 3 },
        300000,
        1800000,
        10
      )
    ).toHaveLength(2);
    // 小樣本失敗率不報：失敗數未滿 3 只剩等待年齡一條
    expect(
      queueAlerts(
        "Export",
        { oldestWaitingMs: 300001, failedRatioPercent: 20, failed: 1 },
        300000,
        1800000,
        10
      )
    ).toHaveLength(1);
  });

  it("dispatcher dedups within cooldown, resends after failure, clears on recovery", async () => {
    let now = 0;
    const send = jest.fn().mockResolvedValue(undefined);
    const dispatcher = new AlertDispatcher([{ name: "test", send }], 1000, () => now);
    const alert: Alert = { key: "k", severity: "warning", message: "m" };
    await dispatcher.dispatch([alert]);
    now = 500;
    await dispatcher.dispatch([alert]);
    expect(send).toHaveBeenCalledTimes(1);
    // 恢復後清除狀態，再發生立即重報
    await dispatcher.dispatch([]);
    await dispatcher.dispatch([alert]);
    expect(send).toHaveBeenCalledTimes(2);

    const failing = jest.fn().mockRejectedValue(new Error("boom"));
    const d2 = new AlertDispatcher([{ name: "test", send: failing }], 1000, () => now);
    await d2.dispatch([alert]);
    await d2.dispatch([alert]);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("webhook requires https and sends discord/slack/generic payload without redirect", async () => {
    expect(() => new WebhookAlertChannel("http://example.com/hook")).toThrow("https");
    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    const channel = new WebhookAlertChannel(
      "https://example.com/hook",
      fetchFn as unknown as typeof fetch
    );
    await channel.send([{ key: "k", severity: "warning", message: "m" }]);
    const [, init] = fetchFn.mock.calls[0];
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body);
    expect(body.content).toContain("k");
    expect(body.text).toBe(body.content);
    expect(body.alerts).toHaveLength(1);
    // Discord content 上限 2000 字元：過長截斷保送達
    await channel.send([{ key: "k", severity: "warning", message: "x".repeat(5000) }]);
    const longBody = JSON.parse(fetchFn.mock.calls[1][1].body);
    expect(longBody.content.length).toBeLessThanOrEqual(2000);
    expect(longBody.content).toContain("已截斷");
  });
});
