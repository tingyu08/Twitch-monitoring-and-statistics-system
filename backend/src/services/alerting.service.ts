/**
 * 主動告警（定案：預設啟用，見 docs/technical/pending-decisions.md）。
 *
 * ALERT_ENABLED 未設即啟用（明寫 false 才關），定期評估 job 狀態
 * 與收益/匯出佇列訊號，經通道抽象送出：
 * - LogAlertChannel：永遠存在（啟用時）。
 * - WebhookAlertChannel：ALERT_WEBHOOK_URL 有設才建；只接受 https
 *   （URL 常含 token，http 會明文外洩，定案只接受 https）、
 *   不跟隨轉址、逾時、失敗只記錯誤名稱不記 URL（fetch 錯誤訊息
 *   可能帶完整 URL，logger 遮罩蓋不到路徑裡的 token）。
 *   payload 同時帶 content（Discord）/ text（Slack）/ alerts（通用）。
 * 節流去重：同 key 冷卻期內不重送；送出失敗不消耗冷卻（下輪重送）；
 * 訊號恢復後清除狀態，之後再發生可立即再報。
 * 程序本身掛掉時發不出告警，仍需外部監控（見 docs/technical/pending-decisions.md）。
 */
import { logger } from "../utils/logger";
import type { JobStatusEntry, JobStatusName } from "../utils/job-status";

export interface Alert {
  key: string;
  severity: "warning" | "critical";
  message: string;
}

export interface AlertChannel {
  readonly name: string;
  send(alerts: Alert[]): Promise<void>;
}

export class LogAlertChannel implements AlertChannel {
  readonly name = "log";
  async send(alerts: Alert[]): Promise<void> {
    for (const alert of alerts) {
      logger.warn("Alerting", `[${alert.severity}] ${alert.key}: ${alert.message}`);
    }
  }
}

const WEBHOOK_TIMEOUT_MS = 10_000;

export class WebhookAlertChannel implements AlertChannel {
  readonly name = "webhook";
  private readonly url: string;
  private readonly fetchFn: typeof fetch;

  constructor(url: string, fetchFn: typeof fetch = fetch) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("[backend/env] ALERT_WEBHOOK_URL 不是合法 URL。");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("[backend/env] ALERT_WEBHOOK_URL 只接受 https。");
    }
    this.url = url;
    this.fetchFn = fetchFn;
  }

  async send(alerts: Alert[]): Promise<void> {
    const fullText = alerts.map((a) => `[${a.severity}] ${a.key}: ${a.message}`).join("\n");
    // Discord content 上限 2000 字元，超過回 400 且每輪重送都失敗；截斷保送達。
    const text =
      fullText.length > 1900 ? `${fullText.slice(0, 1900)}\n…（告警過長已截斷）` : fullText;
    const response = await this.fetchFn(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: text, text, alerts }),
      redirect: "error",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`webhook responded ${response.status}`);
    }
  }
}

/**
 * 佇列告警判斷（performance 路由與告警評估共用）。
 * 失敗率另要求失敗數至少 3：佇列只保留最近完成/失敗紀錄且無
 * 時效，小樣本（如 5 次匯出失敗 1 次 = 20%）不該每小時重報。
 */
export function queueAlerts(
  label: string,
  queue: {
    oldestWaitingMs?: number;
    oldestActiveMs?: number;
    failedRatioPercent?: number;
    failed?: number;
  } | null,
  waitingMs: number,
  activeMs: number,
  failedRatio: number
): string[] {
  if (!queue) return [`${label} queue stats unavailable`];
  const alerts: string[] = [];
  if ((queue.oldestWaitingMs || 0) > waitingMs) {
    alerts.push(`${label} queue waiting oldest > ${waitingMs / 1000}s`);
  }
  if ((queue.oldestActiveMs || 0) > activeMs) {
    alerts.push(`${label} queue active oldest > ${activeMs / 1000}s`);
  }
  if ((queue.failedRatioPercent || 0) > failedRatio && (queue.failed || 0) >= 3) {
    alerts.push(`${label} queue failed ratio > ${failedRatio}%`);
  }
  return alerts;
}

/**
 * 每個 job 的告警頻率分類，型別強制涵蓋全部 JobStatusName：
 * 新增 job 未分類就編譯失敗，不會再漏列每日 job。
 * - daily：每日一輪，連錯一次就該報（等門檻 3 次 = 3 天；worker
 *   類計數還會被隔天首筆成功歸零，可能永遠到不了門檻）。
 * - dailyWithCatchUp：每日 cron 但失敗後有補跑重試，維持 env 門檻，
 *   補跑也連續失敗才報。
 * - intraday：日內多輪，用 env 門檻。
 */
const JOB_ALERT_CADENCE: Record<JobStatusName, "daily" | "dailyWithCatchUp" | "intraday"> = {
  "aggregate-daily-messages": "intraday",
  "auto-join-live-channels": "intraday",
  "channel-stats-sync": "intraday",
  "cleanup-extension-heartbeat-dedup": "daily",
  "data-retention": "daily",
  "stream-status": "intraday",
  "summary-refresh": "intraday",
  "summary-refresh-persist": "intraday",
  // 每日 cron，失敗後每 30 分鐘補跑，約 1 小時累到門檻
  "sync-subscriptions": "dailyWithCatchUp",
  "sync-subscriptions-worker": "daily",
  "sync-user-follows": "intraday",
  "sync-videos": "intraday",
  "update-lifetime-stats": "daily",
  "update-live-status": "intraday",
  "validate-tokens": "daily",
  "watch-time-reconciliation": "daily",
};

const DAILY_JOB_NAMES = new Set<string>(
  Object.entries(JOB_ALERT_CADENCE)
    .filter(([, cadence]) => cadence === "daily")
    .map(([name]) => name)
);

export interface AlertSignals {
  jobs: JobStatusEntry[];
  queueAlertMessages: string[];
}

export function evaluateAlertSignals(
  signals: AlertSignals,
  thresholds: { jobConsecutiveFailures: number }
): Alert[] {
  const alerts: Alert[] = [];
  for (const job of signals.jobs) {
    if (job.lastError?.code === "JOB_STUCK") {
      alerts.push({
        key: `job-stuck:${job.jobName}`,
        severity: "critical",
        message: `job ${job.jobName} 疑似卡住（JOB_STUCK）`,
      });
      continue;
    }
    // 只計 failed>0 的連續輪次：partial 可能只是截斷/跳過
    // （如追蹤超過上限每小時 partial），用 consecutiveUnsuccessfulRuns
    // 會永久誤報。
    const threshold = DAILY_JOB_NAMES.has(job.jobName) ? 1 : thresholds.jobConsecutiveFailures;
    if (job.consecutiveFailedRuns >= threshold) {
      alerts.push({
        key: `job-failing:${job.jobName}`,
        severity: "warning",
        message:
          `job ${job.jobName} 連續 ${job.consecutiveFailedRuns} 輪有失敗` +
          `（最近一輪 succeeded=${job.lastSucceeded ?? "?"} failed=${job.lastFailed ?? "?"}）`,
      });
    }
  }
  for (const message of signals.queueAlertMessages) {
    alerts.push({ key: `queue:${message}`, severity: "warning", message });
  }
  return alerts;
}

export class AlertDispatcher {
  private readonly lastSentAt = new Map<string, number>();

  constructor(
    private readonly channels: AlertChannel[],
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** 回傳實際送出的告警。全部通道成功才記冷卻；任一失敗下輪重送。 */
  async dispatch(alerts: Alert[]): Promise<Alert[]> {
    const now = this.now();
    const activeKeys = new Set(alerts.map((a) => a.key));
    for (const key of [...this.lastSentAt.keys()]) {
      if (!activeKeys.has(key)) this.lastSentAt.delete(key);
    }
    const due = alerts.filter((a) => {
      const last = this.lastSentAt.get(a.key);
      return last === undefined || now - last >= this.cooldownMs;
    });
    if (due.length === 0) return [];
    let allOk = true;
    for (const channel of this.channels) {
      try {
        await channel.send(due);
      } catch (error) {
        allOk = false;
        // 只記名稱/訊息代碼，不記原始 error（webhook URL 可能在裡面）
        const label = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
        logger.warn("Alerting", `告警通道 ${channel.name} 送出失敗（${label}），下輪重送`);
      }
    }
    if (allOk) {
      for (const alert of due) this.lastSentAt.set(alert.key, now);
    }
    return due;
  }
}
