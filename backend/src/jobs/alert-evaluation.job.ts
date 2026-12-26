/**
 * AEX（rescore-2 #63）：定期告警評估。ALERT_ENABLED 未設（預設）時
 * 不建計時器；啟用後每 ALERT_EVALUATION_INTERVAL_MS 評估一次
 * job 狀態 + 收益/匯出佇列（門檻與 performance 路由共用）。
 * 不掛 cron registry（setInterval 非 cron task），由 jobs/index
 * 在多實例拒絕 cron 之前啟動、stopAllJobs 一併停止——多實例正是
 * 需要告警的時候。webhook 未設只寫 log，不外送。
 */
import { readEnv } from "../config/env-schema";
import {
  AlertDispatcher,
  LogAlertChannel,
  WebhookAlertChannel,
  evaluateAlertSignals,
  queueAlerts,
  type AlertChannel,
} from "../services/alerting.service";
import { getJobStatusSnapshot } from "../utils/job-status";
import { revenueSyncQueue } from "../utils/revenue-sync-queue";
import { dataExportQueue } from "../utils/data-export-queue";
import { logger } from "../utils/logger";

let timer: NodeJS.Timeout | null = null;
let dispatcher: AlertDispatcher | null = null;
let evaluating = false;

export async function evaluateAlertsOnce(
  activeDispatcher: AlertDispatcher = dispatcher as AlertDispatcher
): Promise<void> {
  if (!activeDispatcher || evaluating) return;
  evaluating = true;
  try {
    const [revenueResult, exportResult] = await Promise.allSettled([
      revenueSyncQueue.getStatus(),
      dataExportQueue.getStatus(),
    ]);
    const queueAlertMessages = [
      ...queueAlerts(
        "Revenue",
        revenueResult.status === "fulfilled" ? revenueResult.value : null,
        120000,
        180000,
        5
      ),
      ...queueAlerts(
        "Export",
        exportResult.status === "fulfilled" ? exportResult.value : null,
        300000,
        1800000,
        10
      ),
    ];
    const alerts = evaluateAlertSignals(
      { jobs: getJobStatusSnapshot(), queueAlertMessages },
      { jobConsecutiveFailures: readEnv("ALERT_JOB_CONSECUTIVE_FAILURES") }
    );
    await activeDispatcher.dispatch(alerts);
  } catch (error) {
    logger.warn("Alerting", "告警評估失敗（下輪重試）", error);
  } finally {
    evaluating = false;
  }
}

/** 回傳是否啟動。ALERT_ENABLED=false（預設）直接回 false。 */
export function startAlertEvaluation(): boolean {
  if (timer) return true;
  if (!readEnv("ALERT_ENABLED")) return false;
  const channels: AlertChannel[] = [new LogAlertChannel()];
  const webhookUrl = readEnv("ALERT_WEBHOOK_URL");
  if (webhookUrl) channels.push(new WebhookAlertChannel(webhookUrl));
  dispatcher = new AlertDispatcher(channels, readEnv("ALERT_COOLDOWN_MS"));
  const intervalMs = readEnv("ALERT_EVALUATION_INTERVAL_MS");
  timer = setInterval(() => void evaluateAlertsOnce(), intervalMs);
  timer.unref?.();
  logger.info(
    "Alerting",
    `主動告警已啟用（每 ${intervalMs}ms 評估，通道：${channels.map((c) => c.name).join(",")}）`
  );
  return true;
}

export function stopAlertEvaluation(): void {
  if (timer) clearInterval(timer);
  timer = null;
  dispatcher = null;
}
