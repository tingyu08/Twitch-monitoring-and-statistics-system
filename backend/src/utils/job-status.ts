/**
 * 共用 job 執行狀態（第 6 輪審查 VU / rescore ERR-2）。
 *
 * 背景 job 以前把失敗算成功：單項失敗只寫 log、結尾照樣
 * recordJobSuccess，Twitch 全掛時 /api/health/detailed 快照仍顯示正常。
 * 這裡記錄每個 job 最近一次「完成」的結果（成功/部分/失敗與計數），
 * 由 health detailed 的 components.jobs 輸出，讓假成功看得見。
 *
 * 與 job-circuit-breaker 分工不同：熔斷器只管 transient DB 連線錯誤
 * （決定要不要暫停下一輪），這裡管業務成敗（給人看的狀態）。
 *
 * 不存錯誤 message：Prisma 錯誤可能帶 DB 主機/埠，Twurple 錯誤可能
 * 含 client_secret（見 twitch-auth-error.ts）。只存 name/code/statusCode，
 * 且經字元白名單過濾。
 */

import { logger } from "./logger";

export type JobRunOutcome = "success" | "partial" | "failure";

export interface JobRunCounts {
  succeeded: number;
  failed: number;
  /** 記憶體保護等主動跳過的項目數；>0 時整輪不算完整成功。 */
  skipped?: number;
  /**
   * 查無資料項目數（帳號已刪除/封禁、處理途中被停用、token 已判定
   * 失效等）；不算成功也不算失敗。
   */
  notFound?: number;
  /** 逾時提前結束、清單截斷等未跑完的情況。 */
  incomplete?: boolean;
  error?: unknown;
}

export interface JobStatusEntry {
  jobName: string;
  lastOutcome: JobRunOutcome | "unknown";
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastSucceeded: number | null;
  lastFailed: number | null;
  lastSkipped: number | null;
  lastNotFound: number | null;
  consecutiveUnsuccessfulRuns: number;
  /** AEX #63：連續 failed>0 輪次（partial 截斷/跳過不計，告警用）。 */
  consecutiveFailedRuns: number;
  lastError: { name: string; code?: string; statusCode?: number } | null;
}

/**
 * 已接上 job-status 的 job 名稱（有熔斷器者與 JOB_CIRCUIT_BREAKER_NAME
 * 相同字串）。尚未跑過的顯示 unknown，不可當 healthy——重啟後每日
 * job 最久約 24 小時才有第一筆（WV 接齊其餘主要 job）。
 * 新增 job 時把名稱加進來並在結尾呼叫 recordJobRun；jobName 型別
 * 收窄為本清單聯集，拼錯名稱編譯期就擋下。
 */
export const JOB_STATUS_EXPECTED_NAMES = [
  "aggregate-daily-messages",
  "auto-join-live-channels",
  "channel-stats-sync",
  "cleanup-extension-heartbeat-dedup",
  "data-retention",
  "stream-status",
  // ZF：summary-refresh 自製佇列（非 cron），flush 卡住無其他可見性
  "summary-refresh",
  // ZL：維護狀態持久化獨立記帳，persist 失敗/卡住不污染 flush 結果
  "summary-refresh-persist",
  "sync-subscriptions",
  // AES（#68）：訂閱同步 worker 實際成敗（producer 只代表入列）
  "sync-subscriptions-worker",
  "sync-user-follows",
  "sync-videos",
  "update-lifetime-stats",
  "update-live-status",
  "validate-tokens",
  "watch-time-reconciliation",
] as const;

export type JobStatusName = (typeof JOB_STATUS_EXPECTED_NAMES)[number];

type MutableEntry = Omit<JobStatusEntry, "lastOutcome"> & {
  lastOutcome: JobRunOutcome;
};

const entries = new Map<string, MutableEntry>();

const SAFE_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

function sanitizeError(error: unknown): JobStatusEntry["lastError"] {
  if (!error || typeof error !== "object") return null;
  const props = error as { name?: unknown; code?: unknown; statusCode?: unknown };
  const name = typeof props.name === "string" && SAFE_TOKEN.test(props.name) ? props.name : "Error";
  const result: NonNullable<JobStatusEntry["lastError"]> = { name };
  if (typeof props.code === "string" && SAFE_TOKEN.test(props.code)) {
    result.code = props.code;
  }
  if (typeof props.statusCode === "number" && Number.isInteger(props.statusCode)) {
    result.statusCode = props.statusCode;
  }
  return result;
}

function resolveLastError(
  outcome: JobRunOutcome,
  error: unknown,
  prevLastError: JobStatusEntry["lastError"]
): JobStatusEntry["lastError"] {
  // WV 殘餘：成功輪次清除舊 lastError，避免 health 顯示過期錯誤；
  // partial/failure 且未帶 error 時保留上次錯誤供診斷。
  // YY 例外：JOB_STUCK 是看門狗對「疑似卡住」的暫時判定，慢輪
  // 結束後若是 partial 且沒帶 error，舊判定已不成立，不可殘留。
  if (outcome === "success") {
    return null;
  }
  if (error !== undefined) {
    return sanitizeError(error);
  }
  return prevLastError?.code === "JOB_STUCK" ? null : prevLastError;
}

export function recordJobRun(jobName: JobStatusName, counts: JobRunCounts): JobRunOutcome {
  const skipped = counts.skipped ?? 0;
  const notFound = counts.notFound ?? 0;
  let outcome: JobRunOutcome;
  if (counts.failed > 0 && counts.succeeded === 0) {
    outcome = "failure";
  } else if (counts.failed > 0 || skipped > 0 || counts.incomplete) {
    // 部分失敗/跳過/未跑完：不可顯示為完整成功（ERR-2）。
    // notFound 是帳號不存在、處理途中被停用或 token 已判定失效的
    // 正常情況，不降級，否則一個被 ban 的頻道會讓 health 永遠黃燈。
    outcome = "partial";
  } else {
    outcome = "success";
  }

  const now = new Date().toISOString();
  const prev = entries.get(jobName);
  entries.set(jobName, {
    jobName,
    lastOutcome: outcome,
    lastRunAt: now,
    lastSuccessAt: outcome === "success" ? now : (prev?.lastSuccessAt ?? null),
    lastSucceeded: counts.succeeded,
    lastFailed: counts.failed,
    lastSkipped: skipped,
    lastNotFound: notFound,
    consecutiveUnsuccessfulRuns:
      outcome === "success" ? 0 : (prev?.consecutiveUnsuccessfulRuns ?? 0) + 1,
    consecutiveFailedRuns: counts.failed > 0 ? (prev?.consecutiveFailedRuns ?? 0) + 1 : 0,
    // WV 殘餘：成功輪次清除舊 lastError，避免 health 顯示過期錯誤；
    // partial/failure 且未帶 error 時保留上次錯誤供診斷。
    lastError: resolveLastError(outcome, counts.error, prev?.lastError ?? null),
  });
  return outcome;
}

export function getJobStatusSnapshot(): JobStatusEntry[] {
  const names = new Set<string>([...JOB_STATUS_EXPECTED_NAMES, ...entries.keys()]);
  return Array.from(names)
    .sort((a, b) => a.localeCompare(b))
    .map((jobName) => {
      const entry = entries.get(jobName);
      if (entry) return { ...entry };
      return {
        jobName,
        lastOutcome: "unknown" as const,
        lastRunAt: null,
        lastSuccessAt: null,
        lastSucceeded: null,
        lastFailed: null,
        lastSkipped: null,
        lastNotFound: null,
        consecutiveUnsuccessfulRuns: 0,
        consecutiveFailedRuns: 0,
        lastError: null,
      };
    });
}

/** 測試用：重置 job 狀態（比照 startup-state 的 reset 慣例）。 */
export function resetJobStatusForTests(): void {
  entries.clear();
}

/**
 * YY：每小時 cron job 共用看門狗門檻。合法慢輪上限估算：
 * aggregate 90 天 × 重試 2 次 × (maxWait 6s + tx timeout 15s) ≈ 63 分；
 * channel-stats Twitch 全掛時每批約 15.5s，約 3,900 台才破 90 分；
 * sync-user-follows 逐使用者有 Helix 逾時、並發 5。90 分 = 1.5 個
 * cron 週期，慢輪誤報只暫時 degraded、結束的 recordJobRun 覆寫。
 */
export const HOURLY_JOB_STUCK_MS = 90 * 60 * 1000;

/**
 * YY：每日 job 共用看門狗門檻（cleanup / data-retention /
 * validate-tokens）。分批刪除每批至少約 0.3s，要刪上億列才破
 * 6 小時；token 逐一 10s 逾時也要約 6,400 個才破。誤報成本是
 * 暫時 degraded，漏報是 health 永遠顯示上次 success。
 */
export const DAILY_JOB_STUCK_MS = 6 * 60 * 60 * 1000;

/**
 * YY：卡住看門狗（YL/YR 定案的共用版；stream-status /
 * update-live-status 帶額外計數、維持各自實作）。
 *
 * 背景：health 只看 lastOutcome、無 staleness 檢查，任一 await
 * 永不返回時 isRunning 永久卡住、後續 cron 靜默略過，health
 * 卻一直顯示上次 success。看門狗到期只記 failure 讓卡住看得見，
 * 不釋放 isRunning——寫入 guard 串行下新輪第一次寫入照樣卡，
 * 且舊輪復活會與新輪並行寫入；需人工重啟。succeeded 固定 0：
 * recordJobRun 只有 failed>0 且 succeeded=0 才判 failure、health
 * 也只有 failure 才降整體。只是慢時本輪結束的 recordJobRun 會
 * 覆寫（partial 無 error 時 JOB_STUCK lastError 亦清除，見上）。
 *
 * 呼叫端責任：熔斷略過路徑不啟動；所有 return 路徑都要 disarm
 * （放 finally）。回傳 disarm 冪等；閉包持有 timer，不用 jobName
 * 為鍵的 Map——無重入守衛的 job 兩輪重疊時不可互相解除。
 */
export function armJobStuckWatchdog(
  jobName: JobStatusName,
  stuckMs: number,
  getStage?: () => string
): () => void {
  // setTimeout 延遲超過 2^31-1 會溢位成約 1ms 立刻觸發；
  // 門檻可能來自無上限的 env（如 LIFETIME_UPDATE_MAX_RUNTIME_MS）。
  const delayMs = Math.min(Math.max(stuckMs, 0), 2_147_483_647);
  const handle = setTimeout(() => {
    // 先記錄再寫 log；getStage 拋錯不可讓 timer 回呼變
    // uncaughtException 把後端打掛。
    recordJobRun(jobName, {
      succeeded: 0,
      failed: 1,
      incomplete: true,
      error: Object.assign(new Error(`${jobName} job stuck`), { code: "JOB_STUCK" }),
    });
    let stage = "";
    try {
      const value = getStage?.();
      if (value) {
        stage = `，階段：${value}`;
      }
    } catch {
      // stage 只是 log 輔助，取不到不影響已記錄的 failure
    }
    logger.error(
      "Jobs",
      `${jobName} 任務疑似卡住（已執行 ${delayMs}ms${stage}），` +
        "不強制釋放以免與舊輪並行寫入；若持續發生請重啟後端"
    );
  }, delayMs);
  handle.unref?.();
  let disarmed = false;
  return () => {
    if (disarmed) {
      return;
    }
    disarmed = true;
    clearTimeout(handle);
  };
}
