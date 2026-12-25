/**
 * 第 6 輪審查 WA（ARC-5）：後端環境變數集中宣告與驗證（第一批）。
 *
 * 設計（與 Claude 辯論共識）：
 * - 本模組只 import zod，import 時不載 dotenv、不 throw，避免 utils/db
 *   模組為了讀一個數值就被 env.ts 的密鑰必填檢查擋下（script、測試、
 *   deploy 換版前的一次性檢查容器都只需要部分變數）。
 * - 呼叫端用 readEnv 取值：原本在模組頂層讀的照樣在頂層讀、
 *   原本每次呼叫讀的照樣每次讀，凍結時機不變，既有測試不用改。
 * - validateEnv() 由 env.ts 在 dotenv 載入後、以及 db/prisma.ts 在
 *   import 時呼叫：嚴格欄位非法就聚合 throw（fail-fast），寬鬆欄位
 *   非法退回預設並回傳警告字串由呼叫端印出。
 * - 嚴格/寬鬆分級原則：非法值現在會弄壞功能（NaN 進 setInterval 變
 *   ~1ms 迴圈、熔斷永遠不開、上限失效、清理 cutoff 變 NaN 刪光檔案）
 *   的就嚴格；原本已有明確 fallback 的保留 fallback，只加啟動警告。
 * - 空字串（含純空白）視同未設，沿用 RD 慣例。
 * - 錯誤訊息只列變數名與預期格式，不印原始值（避免密鑰類誤入 log）。
 */
import { z } from "zod";

// setTimeout/setInterval 超過此值會溢位成 1ms，餵給計時器的毫秒值上限。
const TIMER_MAX_MS = 2147483647;

interface Field<T> {
  schema: z.ZodType<T>;
  /** 預期格式說明，驗證失敗時附在錯誤訊息裡。 */
  hint: string;
  /** 有值代表寬鬆欄位：非法時退回此預設（與未設時的預設相同）。 */
  lenientFallback?: T;
}

function strict<T>(schema: z.ZodType<T>, hint: string): Field<T> {
  return { schema, hint };
}

function lenient<T>(schema: z.ZodType<T>, hint: string, fallback: T): Field<T> {
  return { schema, hint, lenientFallback: fallback };
}

interface NumericOptions {
  min?: number;
  max?: number;
  /** 必須大於 0（0 會造成刪除全部、永不過期、忙碌迴圈等後果）。 */
  positive?: boolean;
}

function numericSchema(options: NumericOptions): z.ZodType<number> {
  let schema = z.coerce.number({ error: "必須是數字" }).finite("必須是有限數字");
  if (options.positive) {
    schema = schema.gt(0, "必須大於 0");
  } else if (options.min !== undefined) {
    schema = schema.min(options.min, `必須 >= ${options.min}`);
  }
  if (options.max !== undefined) {
    schema = schema.max(options.max, `必須 <= ${options.max}`);
  }
  return schema;
}

/** 有預設值的數值欄位；未設（或空字串）回預設。 */
function numericField(defaultValue: number, options: NumericOptions = {}): z.ZodType<number> {
  return z
    .union([z.undefined(), numericSchema(options)])
    .transform((value) => value ?? defaultValue);
}

/**
 * 無預設值的數值欄位：未設回 undefined，保留「有沒有設」的語意
 * （MEMORY_*_MB 靠它決定是否改用 heap 比例、SLOW_QUERY 衍生預設靠它）。
 */
function optionalNumericField(options: NumericOptions = {}): z.ZodType<number | undefined> {
  return z.union([z.undefined(), numericSchema(options)]);
}

/**
 * 布林欄位：只收 "true"/"false"，未設為 false。
 * 不放寬大小寫或 1/yes：server.ts、jobs/index.ts 仍以 === "true" 判斷
 * （本批不能改），放寬會讓兩邊判斷不一致；設錯字直接啟動失敗，
 * 好過悄悄當 false 或悄悄啟用。
 */
function booleanField(): z.ZodType<boolean> {
  return z.union([z.undefined(), z.enum(["true", "false"])]).transform((value) => value === "true");
}

const BOOLEAN_HINT = "只能是 true 或 false";
const NON_NEGATIVE_HINT = "必須是 >= 0 的數字";
const POSITIVE_HINT = "必須是 > 0 的數字";

const FIELDS = {
  // ── 伺服器與 WebSocket ──────────────────────────────────────────────
  PORT: strict(numericField(4000, { min: 0, max: 65535 }), "必須是 0–65535 的數字"),
  CHANNEL_UPDATE_DEBOUNCE_MS: strict(
    numericField(800, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  MAX_PENDING_CHANNEL_UPDATES: strict(numericField(5000, { min: 0 }), NON_NEGATIVE_HINT),
  ENABLE_MONITORING: strict(booleanField(), BOOLEAN_HINT),
  ENABLE_DISTRIBUTED_MODE: strict(booleanField(), BOOLEAN_HINT),
  EVENTSUB_ENABLED: strict(booleanField(), BOOLEAN_HINT),
  EVENTSUB_RECONCILE_INTERVAL_MS: strict(
    numericField(30 * 60 * 1000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT
  ),

  // ── Redis ───────────────────────────────────────────────────────────
  // 連線字串不驗格式：ioredis 解析失敗時本來就有錯誤處理，格式驗證
  // 只會誤擋合法的特殊寫法。別名優先序由 redis-client 決定。
  REDIS_URL: strict(z.string().optional(), "字串"),
  REDIS_URI: strict(z.string().optional(), "字串"),
  REDIS_CONNECTION_STRING: strict(z.string().optional(), "字串"),
  REDIS_FAILURE_THRESHOLD: strict(numericField(5, { min: 0 }), NON_NEGATIVE_HINT),
  // 0 合法（測試與即時重試情境），不可要求 > 0。
  REDIS_CIRCUIT_BREAKER_MS: strict(
    numericField(30000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),

  // ── Job 寫入保護 ────────────────────────────────────────────────────
  // 間隔原本 parseGapMs 非法退預設，保留寬鬆；0 代表關閉間隔，合法。
  JOB_WRITE_GAP_MS: lenient(numericField(0, { min: 0, max: TIMER_MAX_MS }), NON_NEGATIVE_HINT, 0),
  JOB_BULK_DELETE_WRITE_GAP_MS: lenient(
    numericField(300, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    300
  ),
  JOB_WRITE_GUARD_MODE: strict(
    z.union([z.undefined(), z.enum(["keyed", "global"])]).transform((value) => value ?? "keyed"),
    "只能是 keyed 或 global"
  ),
  JOB_WRITE_GUARD_KEY_RETENTION_MS: strict(
    numericField(600000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  JOB_WRITE_GUARD_KEY_CLEANUP_TRIGGER_SIZE: strict(
    numericField(200, { min: 0 }),
    NON_NEGATIVE_HINT
  ),

  // ── 記憶體門檻 ──────────────────────────────────────────────────────
  // WARNING/CRITICAL/MAX 不給 schema 預設：memory-monitor 與 sync-videos
  // 靠「有沒有設」決定是否改用 heap 比例，預設值（350/420/450）留在
  // memory-thresholds 套用。
  MEMORY_WARNING_MB: strict(optionalNumericField({ positive: true }), POSITIVE_HINT),
  MEMORY_CRITICAL_MB: strict(optionalNumericField({ positive: true }), POSITIVE_HINT),
  MEMORY_MAX_MB: strict(optionalNumericField({ positive: true }), POSITIVE_HINT),
  // 目前無消費者，寬鬆處理，死變數不擋啟動。
  MEMORY_GC_TRIGGER_MB: lenient(numericField(380, { positive: true }), POSITIVE_HINT, 380),
  // 以下原本以動態 key 讀取（readRatioEnv/readPositiveNumberEnv）且
  // 非法退預設，保留寬鬆；WA 同步補進 .env.example（先前漏列）。
  MEMORY_HEAP_WARNING_RATIO: lenient(
    numericField(0.8).pipe(z.number().gt(0, "必須 > 0").lt(1, "必須 < 1")),
    "必須是 0–1 之間的數字（不含 0 與 1）",
    0.8
  ),
  MEMORY_HEAP_CRITICAL_RATIO: lenient(
    numericField(0.9).pipe(z.number().gt(0, "必須 > 0").lt(1, "必須 < 1")),
    "必須是 0–1 之間的數字（不含 0 與 1）",
    0.9
  ),
  MEMORY_CRITICAL_CONFIRM_CHECKS: lenient(numericField(2, { positive: true }), POSITIVE_HINT, 2),
  MEMORY_CRITICAL_COOLDOWN_MS: lenient(
    numericField(5 * 60 * 1000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT,
    5 * 60 * 1000
  ),

  // ── DB / 慢查詢 ─────────────────────────────────────────────────────
  SLOW_QUERY_THRESHOLD_MS: strict(numericField(1000, { min: 0 }), NON_NEGATIVE_HINT),
  SLOW_QUERY_LOG_THROTTLE_MS: strict(
    numericField(120000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // 預設由 throttle 推導（max(10 分鐘, throttle×10)），留在呼叫端。
  SLOW_QUERY_LOG_STATE_TTL_MS: strict(
    optionalNumericField({ min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  SLOW_QUERY_TOP_N: strict(numericField(0, { min: 0 }), NON_NEGATIVE_HINT),
  // 預設等於 throttle，留在呼叫端。
  SLOW_QUERY_TOP_N_WINDOW_MS: strict(
    optionalNumericField({ min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // 呼叫端仍以 Math.max(100, …) 夾下限。
  SLOW_QUERY_LOG_STATE_MAX_ENTRIES: strict(numericField(5000, { min: 0 }), NON_NEGATIVE_HINT),
  SLOW_QUERY_AGGREGATE_MAX_ENTRIES: strict(numericField(5000, { min: 0 }), NON_NEGATIVE_HINT),
  SLOW_QUERY_LOG_IGNORE: strict(z.string().optional(), "逗號分隔字串"),
  // 呼叫端以 Math.max(1, …) 夾下限，0 沿用現行行為（等同 1 分鐘）。
  PRISMA_KEEP_ALIVE_MINUTES: strict(numericField(5, { min: 0 }), NON_NEGATIVE_HINT),
  PRISMA_KEEP_ALIVE_TIMEOUT_MS: strict(
    numericField(15000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT
  ),

  // ── Twitch OAuth ────────────────────────────────────────────────────
  TWITCH_OAUTH_TIMEOUT_MS: strict(
    numericField(20000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // 預設等於 TWITCH_OAUTH_TIMEOUT_MS，留在呼叫端。
  TWITCH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS: strict(
    optionalNumericField({ min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // 呼叫端以 Math.max(…, 1) 夾下限；要擋的是 NaN 讓重試迴圈一次都不跑。
  TWITCH_OAUTH_MAX_ATTEMPTS: strict(numericField(3, { min: 0 }), NON_NEGATIVE_HINT),
  TWITCH_OAUTH_RETRY_BASE_DELAY_MS: strict(
    numericField(400, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),

  // ── 其他高風險數值 ──────────────────────────────────────────────────
  REVENUE_SYNC_TIMEOUT: strict(
    numericField(25000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT
  ),
  // 0 或 NaN 會讓清理 cutoff 失效、刪掉所有匯出檔，必須 > 0。
  EXPORT_EXPIRY_HOURS: strict(numericField(24, { positive: true }), POSITIVE_HINT),
  // 撤銷延遲上限，0/NaN 會讓快取永不過期或行為未定義，必須 > 0。
  VIEWER_AUTH_SNAPSHOT_TTL_SECONDS: strict(numericField(60, { positive: true }), POSITIVE_HINT),
  // stream-status 與 update-live-status 共用，預設只寫一份。
  STREAM_TRANSITION_GRACE_MS: strict(
    numericField(3 * 60 * 1000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),

  // ── 資料保留（原本動態 key 讀取、非法退預設，保留寬鬆）──────────────
  DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE: lenient(
    numericField(3000, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    3000
  ),
  STREAM_METRIC_RAW_RETENTION_DAYS: lenient(
    numericField(30, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    30
  ),
  STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE: lenient(
    numericField(2000, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    2000
  ),
} as const;

export type EnvKey = keyof typeof FIELDS;
export type EnvValue<K extends EnvKey> = z.infer<(typeof FIELDS)[K]["schema"]>;

/** 本批已集中宣告的變數清單（供防退化掃描測試使用）。 */
export const ENV_SCHEMA_KEYS = Object.keys(FIELDS) as EnvKey[];

function normalizeRaw(raw: string | undefined): string | undefined {
  // 空字串/純空白視同未設（RD 慣例）；z.coerce.number 會把 "" 變 0，必須先濾掉。
  return raw === undefined || raw.trim() === "" ? undefined : raw;
}

function formatIssue(key: string, field: Field<unknown>, error: z.ZodError): string {
  const reasons = [...new Set(error.issues.map((issue) => issue.message))].filter(
    (message) => message !== "Invalid input"
  );
  const detail = reasons.length > 0 ? `（${reasons.join("；")}）` : "";
  return `${key} 設定無效，預期${field.hint}${detail}`;
}

/**
 * 讀取單一已宣告的環境變數並回傳有型別的值。
 * 嚴格欄位非法直接 throw（訊息不含原始值）；寬鬆欄位非法退回預設，
 * 警告由啟動時的 validateEnv 統一印出。
 */
export function readEnv<K extends EnvKey>(
  key: K,
  source: NodeJS.ProcessEnv = process.env
): EnvValue<K> {
  const field = FIELDS[key] as Field<EnvValue<K>>;
  const result = field.schema.safeParse(normalizeRaw(source[key]));
  if (result.success) {
    return result.data;
  }
  if (field.lenientFallback !== undefined) {
    return field.lenientFallback;
  }
  throw new Error(`[backend/env] ${formatIssue(key, field, result.error)}，請修正後重新啟動。`);
}

/**
 * 啟動時驗證全部已宣告變數：嚴格欄位非法聚合 throw（一次列出全部，
 * 不用改一個重啟一次）；寬鬆欄位非法回傳警告字串，由呼叫端印出。
 */
export function validateEnv(source: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const key of ENV_SCHEMA_KEYS) {
    const field = FIELDS[key] as Field<unknown>;
    const result = field.schema.safeParse(normalizeRaw(source[key]));
    if (result.success) {
      continue;
    }
    if (field.lenientFallback !== undefined) {
      warnings.push(
        `[backend/env] ${formatIssue(key, field, result.error)}，已退回預設值 ${String(field.lenientFallback)}。`
      );
    } else {
      errors.push(formatIssue(key, field, result.error));
    }
  }

  if (errors.length > 0) {
    throw new Error(`[backend/env] 環境變數驗證失敗，請修正後重新啟動：\n- ${errors.join("\n- ")}`);
  }
  return warnings;
}
