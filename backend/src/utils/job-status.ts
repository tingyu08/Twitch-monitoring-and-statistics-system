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
  "sync-subscriptions",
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
    // WV 殘餘：成功輪次清除舊 lastError，避免 health 顯示過期錯誤；
    // partial/failure 且未帶 error 時保留上次錯誤供診斷。
    lastError:
      outcome === "success"
        ? null
        : counts.error !== undefined
          ? sanitizeError(counts.error)
          : (prev?.lastError ?? null),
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
        lastError: null,
      };
    });
}

/** 測試用：重置 job 狀態（比照 startup-state 的 reset 慣例）。 */
export function resetJobStatusForTests(): void {
  entries.clear();
}
