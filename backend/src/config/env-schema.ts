/**
 *後端環境變數集中宣告與驗證。
 * 第一批 45 個；第二批補 heartbeat/logger/cache/佇列/jitter 等；
 * 第三批收尾（summary 刷新佇列、viewer 訊息緩衝、stream-status
 * 殘餘數值與 4 個字串 identity/path）；遷移最後 5 個直讀
 * （revenue Twurple client 快取 3 個、chat bot 2 個，總計 123 個）。
 * TWITCH_CLIENT_ID/SECRET 與 10 個 cron 表達式
 * 亦收進 schema（字串直通、空/純空白視同未設），消費端一律 readEnv，
 * 不再三種讀法並存；cron 語法仍由 jobs/index 啟動預檢（schema 只
 * import zod 驗不了），secret 的 production 必填仍由 env.ts 把關。
 * 刻意不進 schema（盤點結論，殘餘清單由 env-example-coverage
 * 測試守護）：NODE_ENV（framework 變數，strict enum 會擋 staging 等
 * 合法部署）、其餘 secrets（只驗存在/格式，env.ts 已有 production
 * 檢查）、redirect URI/admin 白名單（空值語意已安全處理）、
 * scripts 專用變數。
 * 分級原則不變：非法值現在會弄壞功能才嚴格，有明確 fallback 的寬鬆，
 * 今天能正常運作的值不因遷移被擋（大小寫布林、LOG_LEVEL 大寫等照舊）。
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
 * - 空字串（含純空白）視同未設，沿用慣例。
 * - 錯誤訊息只列變數名與預期格式，不印原始值（避免密鑰類誤入 log）。
 */
import { z } from "zod";

// setTimeout/setInterval 超過此值會溢位成 1ms，餵給計時器的毫秒值上限。
const TIMER_MAX_MS = 2147483647;

interface Field<T> {
  schema: z.ZodType<T>;
  /** 預期格式說明，驗證失敗時附在錯誤訊息裡。 */
  hint: string;
  /**
   * 有此屬性代表寬鬆欄位：非法時退回此預設（與未設時的預設相同）。
   * 預設本身可能是 undefined（依環境決定，如 LOG_LEVEL），
   * 所以判斷要用 `"lenientFallback" in field`，不能比對 undefined。
   */
  lenientFallback?: T;
  /** 警告訊息裡的預設說明；未給就印 lenientFallback 的值。 */
  fallbackLabel?: string;
}

function strict<T>(schema: z.ZodType<T>, hint: string): Field<T> {
  return { schema, hint };
}

function lenient<T>(
  schema: z.ZodType<T>,
  hint: string,
  fallback: T,
  fallbackLabel?: string
): Field<T> {
  // lenientFallback 本身可能是 undefined，鍵必須存在（判斷用 in），
  // 不能走 omitUndefined 一併刪掉，否則寬鬆欄位變嚴格欄位。
  return {
    schema,
    hint,
    lenientFallback: fallback,
    ...(fallbackLabel !== undefined ? { fallbackLabel } : {}),
  };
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
 * 布林欄位：只收 "true"/"false"，未設（或空字串，入口正規化）
 * 回 defaultValue（預設 false）。不放寬大小寫或 1/yes：server.ts、
 * jobs/index.ts 仍以 === "true" 判斷，放寬會讓兩邊判斷不一致；
 * 設錯字直接啟動失敗，好過悄悄當 false 或悄悄啟用。預設 true
 * 的欄位（主動告警、孤兒頻道清除）留空等於啟用，要關閉必須
 * 明寫 false。
 */
function booleanField(defaultValue = false): z.ZodType<boolean> {
  return z
    .union([z.undefined(), z.enum(["true", "false"])])
    .transform((value) => (value === undefined ? defaultValue : value === "true"));
}

/** 告警 webhook URL：未設回 undefined；有設必須是合法 https URL（URL 常含 token）。 */
function httpsUrlField(): z.ZodType<string | undefined> {
  return z.union([
    z.undefined(),
    z.string().refine(
      (value) => {
        try {
          return new URL(value).protocol === "https:";
        } catch {
          return false;
        }
      },
      { message: "必須是合法 https URL" }
    ),
  ]);
}

/**
 * 有預設天數、且可停用的保留期限欄位：未設回 defaultDays，
 * 設 0 回 undefined（停用）。0 在 schema 內就轉掉，消費端只認
 * undefined，不必各自判斷——漏判一處，截止點會變成現在而清光資料。
 * 注意回滾陷阱：舊版 schema 下限為 1 且嚴格，.env 寫了 0 再回滾
 * 舊容器會起不來；本版穩定前要停用改設上限值（兩版都合法）。
 */
function retentionDaysField(defaultDays: number, max: number): z.ZodType<number | undefined> {
  return z
    .union([z.undefined(), numericSchema({ min: 0, max })])
    .pipe(z.union([z.undefined(), z.number().int("必須是整數")]))
    .transform((value) => (value === undefined ? defaultDays : value === 0 ? undefined : value));
}

/**
 * 大小寫不敏感布林：cache-manager 原本以 toLowerCase() === "true"
 * 判斷，"TRUE" 合法、" true "（帶空白）與 yes/1 為 false。只轉小寫不 trim，
 * 保留帶空白為「認不得」的現行語意；認不得的值由寬鬆分級退回 false 並警告，
 * 不默默改變、也不 fail-fast。
 */
function caseInsensitiveBooleanField(): z.ZodType<boolean> {
  return z
    .union([
      z.undefined(),
      z
        .string()
        .transform((value) => value.toLowerCase())
        .pipe(z.enum(["true", "false"])),
    ])
    .transform((value) => value === "true");
}

/**
 * 正規化後 enum：LOG_LEVEL/LOG_FORMAT 原本 trim+toLowerCase 後比對，
 * SESSION_WRITE_AUTHORITY 只 toLowerCase。trim 旗標保留各自現行語意；
 * 未設回 undefined，預設由呼叫端或外層 transform 套用。
 */
function normalizedEnumField<const T extends readonly [string, ...string[]]>(
  values: T,
  options: { trim: boolean }
): z.ZodType<T[number] | undefined> {
  return z.union([
    z.undefined(),
    z
      .string()
      .transform((value) => (options.trim ? value.trim() : value).toLowerCase())
      .pipe(z.enum(values)),
  ]);
}

const BOOLEAN_HINT = "只能是 true 或 false";
const NON_NEGATIVE_HINT = "必須是 >= 0 的數字";
const POSITIVE_HINT = "必須是 > 0 的數字";

const FIELDS = {
  // ── 伺服器與 WebSocket ──────────────────────────────────────────────
  // 加整數限制——4000.5 以前 parseInt 截成 4000，改 readEnv 後
  // listen 會 throw，須在 validateEnv 就擋下。
  PORT: strict(
    numericField(4000, { min: 0, max: 65535 }).pipe(z.number().int("必須是整數")),
    "必須是 0–65535 的整數"
  ),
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
  // 非法退預設，保留寬鬆；同步補進 .env.example（先前漏列）。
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
  // 效能指標環形視窗大小。調校變數用 lenient，設錯退回
  // 預設並警告、不擋啟動；呼叫端取整數並夾 10..10000（heap 460MB）。
  PERF_METRICS_HISTORY_SIZE: lenient(numericField(1000, { min: 0 }), NON_NEGATIVE_HINT, 1000),
  // 效能彙總 log 間隔，0 停用。指標不只留記憶體，
  // 定期一行彙總（請求數/5xx 率/p95）讓 log 收集端看得到趨勢。
  PERF_SUMMARY_LOG_INTERVAL_MS: lenient(
    numericField(10 * 60 * 1000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    10 * 60 * 1000
  ),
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
  // 呼叫端以 Math.max(…, 1) 夾下限；要擋的是 NaN 讓重試迴圈一次都不跑。
  TWITCH_OAUTH_MAX_ATTEMPTS: strict(numericField(3, { min: 0 }), NON_NEGATIVE_HINT),
  TWITCH_OAUTH_RETRY_BASE_DELAY_MS: strict(
    numericField(400, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // GDPR 同意模式，已定案 explicit 為預設：登入不寫同意，等同意
  // 橫幅接受全部、自訂確認或同意頁主動接受才寫。login 僅保留為
  // 緊急回滾——切回後未同意者下次登入會被補寫成已同意，不是
  // 無害回滾（定案與改法見 docs/technical/pending-decisions.md）。
  // 打錯字 fail-fast，避免以為已切 explicit 其實沒有。
  CONSENT_MODE: strict(
    z
      .union([z.undefined(), z.enum(["login", "explicit"])])
      .transform((value) => value ?? "explicit"),
    "只能是 login 或 explicit"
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
  // ── 第二批：Heartbeat（NaN 會讓背壓/去重/上限靜默失效，嚴格）────
  // flush 退避最多乘 32（heartbeat-ingest），上限須留乘數空間，
  // 否則 setTimeout 溢位成 ~1ms 忙碌迴圈。
  HEARTBEAT_FLUSH_INTERVAL_MS: strict(
    numericField(5000, { positive: true, max: Math.floor(TIMER_MAX_MS / 32) }),
    POSITIVE_HINT
  ),
  // min 1：0.5 會讓 slice(0, 0.5) 為空、被當成功以 0ms 重排永不寫入。
  HEARTBEAT_FLUSH_BATCH_SIZE: strict(numericField(200, { min: 1 }), "必須是 >= 1 的數字"),
  HEARTBEAT_DEDUP_TTL_MS: strict(numericField(5 * 60 * 1000, { min: 0 }), NON_NEGATIVE_HINT),
  HEARTBEAT_DEDUP_MAX_CACHE_SIZE: strict(numericField(20000, { min: 0 }), NON_NEGATIVE_HINT),
  HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS: strict(
    numericField(60000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT
  ),
  // 會進 SQL ::integer，超出 int4 範圍會讓 flush 連續失敗被當毒丸丟棄。
  HEARTBEAT_DAILY_VIEWER_CAP_SECONDS: strict(
    numericField(90000).pipe(z.number().int("必須是整數").min(1).max(2147483647)),
    "必須是 1–2147483647 的整數"
  ),
  // min 1：0 不是無上限而是全部拒收（503 背壓），NaN 則背壓永遠不觸發。
  HEARTBEAT_BUFFER_MAX_SIZE: strict(numericField(5000, { min: 1 }), "必須是 >= 1 的數字"),
  CHANNEL_ID_CACHE_MAX_SIZE: strict(numericField(5000, { min: 0 }), NON_NEGATIVE_HINT),
  // 清理 job 原本 Math.max(2, Number(x) || 14)：0 視為未設退 14、負數夾 2、
  // 非數字退 14。schema 只驗有限數字並寬鬆退 14，`|| 14` 與 clamp 留呼叫端，
  // 完整保留現行語意（測試鎖住 "0"→14、"-5"→2）。
  HEARTBEAT_DEDUP_RETENTION_DAYS: lenient(numericField(14), "必須是數字", 14),
  HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE: lenient(
    numericField(2000, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    2000
  ),

  // ── 佇列上限（0=全部拒收、NaN=上限失效，嚴格 min 1）────────────
  REVENUE_MEMORY_QUEUE_MAX_SIZE: strict(numericField(500, { min: 1 }), "必須是 >= 1 的數字"),
  REVENUE_QUEUE_MAX_WAITING: strict(numericField(500, { min: 1 }), "必須是 >= 1 的數字"),
  EXPORT_QUEUE_MAX_WAITING: strict(numericField(200, { min: 1 }), "必須是 >= 1 的數字"),

  // ── cron jitter（原本 parseInt，NaN 靜默關閉錯峰；寬鬆退預設
  // 仍保有錯峰，比 fail-fast 合理。0=關閉合法）────────────────────────
  AGGREGATE_DAILY_MESSAGES_CRON_JITTER_MAX_MS: lenient(
    numericField(3000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    3000
  ),
  CHANNEL_STATS_CRON_JITTER_MAX_MS: lenient(
    numericField(5000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    5000
  ),
  SYNC_SUBSCRIPTIONS_CRON_JITTER_MAX_MS: lenient(
    numericField(8000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    8000
  ),
  SYNC_VIDEOS_CRON_JITTER_MAX_MS: lenient(
    numericField(8000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    8000
  ),
  UPDATE_LIVE_STATUS_CRON_JITTER_MAX_MS: lenient(
    numericField(3000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    3000
  ),

  // ── logger（原本 trim+小寫、非法退預設，寬鬆保留）────────────────
  LOG_LEVEL: lenient(
    normalizedEnumField(["debug", "info", "warn", "error"], { trim: true }),
    "只能是 debug/info/warn/error",
    undefined,
    "依環境決定的預設（development=debug、production=info）"
  ),
  LOG_FORMAT: lenient(
    normalizedEnumField(["text", "json"], { trim: true }).transform((value) => value ?? "text"),
    "只能是 text 或 json",
    "text"
  ),
  // 解析（分類覆寫/靜音清單）留 logger，字串直通比照 SLOW_QUERY_LOG_IGNORE。
  LOG_LEVEL_OVERRIDES: strict(z.string().optional(), "逗號分隔字串"),
  LOG_MUTE_CATEGORIES: strict(z.string().optional(), "逗號分隔字串"),

  // ── cache（原本 parsePositiveNumber/parseRatio 退預設+warn，寬鬆；
  // parseFloat 部分解析如 "60%" 現在退預設並警告）──────────────────────
  // 百分比不設上限 100：超過 100 等於關閉該壓力級，今天合法。
  CACHE_TTL_MEDIUM_PRESSURE_PERCENT: lenient(
    numericField(60, { positive: true }),
    POSITIVE_HINT,
    60
  ),
  CACHE_TTL_HIGH_PRESSURE_PERCENT: lenient(numericField(80, { positive: true }), POSITIVE_HINT, 80),
  CACHE_TTL_MEDIUM_FACTOR: lenient(
    numericField(0.75).pipe(z.number().gt(0, "必須 > 0").max(1, "必須 <= 1")),
    "必須是 0–1 之間的數字（不含 0、含 1）",
    0.75
  ),
  CACHE_TTL_HIGH_FACTOR: lenient(
    numericField(0.5).pipe(z.number().gt(0, "必須 > 0").max(1, "必須 <= 1")),
    "必須是 0–1 之間的數字（不含 0、含 1）",
    0.5
  ),
  CACHE_TTL_MIN_SECONDS: lenient(numericField(15, { positive: true }), POSITIVE_HINT, 15),
  CACHE_ADAPTIVE_TTL_ENABLED: lenient(caseInsensitiveBooleanField(), BOOLEAN_HINT, false),
  CACHE_CLEAR_REDIS_NAMESPACE: lenient(caseInsensitiveBooleanField(), BOOLEAN_HINT, false),

  // ── token 驗證 ──────────────────────────────────────────────────
  TOKEN_VALIDATION_DELAY_MS: lenient(
    numericField(100, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    100
  ),
  // 使用端原本就有 finite>0 退 500 的防護，寬鬆並取整（進 Prisma take）。
  TOKENS_NEEDING_REFRESH_LIMIT: lenient(
    numericField(500, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    500
  ),
  // 預設依 NODE_ENV（production=3、其餘=5），未設/非法回 undefined 由呼叫端套。
  TOKEN_VALIDATION_CONCURRENCY: lenient(
    optionalNumericField({ min: 1 }).transform((value) =>
      value === undefined ? undefined : Math.floor(value)
    ),
    "必須是 >= 1 的數字",
    undefined,
    "依環境決定的預設（production=3、其餘=5）"
  ),
  // 0 今天代表每次驗證都寫 DB（合法用法），只擋非數字/負數，寬鬆退 72。
  ACTIVE_TOKEN_TOUCH_INTERVAL_HOURS: lenient(numericField(72, { min: 0 }), NON_NEGATIVE_HINT, 72),

  // ── job 熔斷（原本 parsePositiveIntEnv 退預設，寬鬆；min 1+floor
  // 擋 0.5 這種原本 parseInt 會變 0 再退預設的值）──────────────────────
  JOB_CIRCUIT_BREAKER_FAILURE_THRESHOLD: lenient(
    numericField(3, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    3
  ),
  JOB_CIRCUIT_BREAKER_PAUSE_MS: lenient(
    numericField(300000, { min: 1, max: TIMER_MAX_MS }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    300000
  ),

  // ── DB 連線池（原本只收正整數、非法退預設，寬鬆；1.5 退預設
  // 不 floor，timeout 的 5000 上限 clamp 留 pool-config）────────────────
  DB_POOL_MAX: lenient(
    numericField(10).pipe(z.number().int("必須是整數").positive("必須大於 0")),
    "必須是正整數",
    10
  ),
  DB_POOL_TIMEOUT_MS: lenient(
    numericField(4000).pipe(z.number().int("必須是整數").positive("必須大於 0")),
    "必須是正整數",
    4000
  ),
  // ── DB 語句層 timeout（殘餘：guard 內寫入等鎖永不返回）。
  // 0 = app 不送 startup 參數、沿用 role/DB 預設（不是保證停用）；
  // 下限擋把秒當毫秒填（lock 30）與 idle 小於交易 timeout 上限 15s
  // 誤殺合法交易；上限 TIMER_MAX_MS 是 PG 接受的 int4 毫秒上限，
  // 超過會讓每條新連線被拒。非法退預設（寬鬆，不擋部署）。─────────
  DB_LOCK_TIMEOUT_MS: lenient(
    numericField(20000)
      .pipe(z.number().int("必須是整數").min(0).max(TIMER_MAX_MS))
      .refine((value) => value === 0 || value >= 1000, "必須是 0 或 >= 1000"),
    "必須是 0 或 1000..2147483647 的整數",
    20000
  ),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: lenient(
    numericField(60000)
      .pipe(z.number().int("必須是整數").min(0).max(TIMER_MAX_MS))
      .refine((value) => value === 0 || value >= 20000, "必須是 0 或 >= 20000"),
    "必須是 0 或 20000..2147483647 的整數",
    60000
  ),
  // ── 批次 job 獨立連線池 + statement_timeout。
  // job 池預設 6：lifetime 並行度 5 須小於池大小，留 1 條給同批
  // 其他 job；總量預設 10+6=16（單實例、PG 預設 max_connections
  // 100，VPS 若調低須連同 DB_POOL_MAX 一起核對）。statement_timeout
  // 主池 60s（app 期限上限約 30s，超過沒人在等）、job 池 9 分鐘
  // （小於對帳 withTimeout 10 分鐘，讓 DB 先回 57014 釋放連線）。
  // 0 = 不送參數沿用 role/DB 預設；下限 30s 擋秒當毫秒且須大於
  // lock_timeout 預設 20s（等鎖先變 57014 會失去 55P03 重試分類；
  // lock 自訂更大時 pool-config 再夾）。非法退預設（寬鬆）。──────
  DB_JOB_POOL_MAX: lenient(
    numericField(6).pipe(z.number().int("必須是整數").positive("必須大於 0")),
    "必須是正整數",
    6
  ),
  DB_STATEMENT_TIMEOUT_MS: lenient(
    numericField(60000)
      .pipe(z.number().int("必須是整數").min(0).max(TIMER_MAX_MS))
      .refine((value) => value === 0 || value >= 30000, "必須是 0 或 >= 30000"),
    "必須是 0 或 30000..2147483647 的整數",
    60000
  ),
  DB_JOB_STATEMENT_TIMEOUT_MS: lenient(
    numericField(540000)
      .pipe(z.number().int("必須是整數").min(0).max(TIMER_MAX_MS))
      .refine((value) => value === 0 || value >= 30000, "必須是 0 或 >= 30000"),
    "必須是 0 或 30000..2147483647 的整數",
    540000
  ),

  // ── 其他 ────────────────────────────────────────────────────────
  CHANNEL_UPDATE_MIN_INTERVAL_MS: strict(numericField(15000, { min: 0 }), NON_NEGATIVE_HINT),
  STREAM_ONLINE_DEBOUNCE_MS: strict(numericField(10 * 60 * 1000, { min: 0 }), NON_NEGATIVE_HINT),
  STREAM_OFFLINE_DEBOUNCE_MS: strict(numericField(3 * 60 * 1000, { min: 0 }), NON_NEGATIVE_HINT),
  CHANNEL_INFO_BY_ID_TTL_MS: strict(numericField(30000, { min: 0 }), NON_NEGATIVE_HINT),
  CHANNEL_INFO_BY_ID_MAX_ENTRIES: strict(numericField(2000, { min: 0 }), NON_NEGATIVE_HINT),
  // parseInt 現況："2h" 會變 2ms、刪掉產生中的匯出目錄，必須嚴格。
  EXPORT_STALE_PROCESSING_JOB_TTL_MS: strict(
    numericField(2 * 60 * 60 * 1000, { positive: true }),
    POSITIVE_HINT
  ),
  BFF_SLOW_QUERY_THRESHOLD_MS: strict(numericField(2000, { min: 0 }), NON_NEGATIVE_HINT),
  LIFETIME_UPDATE_MAX_RUNTIME_MS: strict(
    numericField(20 * 60 * 1000, { positive: true }),
    POSITIVE_HINT
  ),
  // 呼叫端 Math.max(1, …) 夾下限（0 夾成 1 合法）；要擋的是 NaN 穿透
  // Math.max 讓 slice(0, NaN) 為空、到期刪除一筆都不執行。
  ACCOUNT_DELETION_EXECUTION_CONCURRENCY: strict(numericField(4, { min: 0 }), NON_NEGATIVE_HINT),
  // LIFETIME_PERCENTILE_RECOMPUTE_WINDOW_HOURS 已隨排名視窗閘門
  // 一併刪除（見 aggregator updatePercentileRankings）；正式環境殘留
  // 該變數無害，validateEnv 只檢查已宣告的 key。
  // NaN 會讓多實例 cron 拒絕守衛靜默失效，嚴格。
  BACKEND_INSTANCE_COUNT: strict(numericField(1, { min: 0 }), NON_NEGATIVE_HINT),
  // bytes 解析："abc"→null 等於無上限、"1m"→1 byte 幾乎全 413（實測），
  // 嚴格限制數字+選填單位；前後空白 bytes 也會誤解析，一併擋下。
  JSON_BODY_LIMIT: strict(
    z
      .union([z.undefined(), z.string().regex(/^\d+(\.\d+)?\s*(b|kb|mb|gb|tb)?$/i, "格式錯誤")])
      .transform((value) => value ?? "1mb"),
    "必須是數字加選填單位 b/kb/mb/gb/tb（如 1mb）"
  ),
  // 原本只 toLowerCase、打錯字靜默退 job；寬鬆退 job 並警告。
  SESSION_WRITE_AUTHORITY: lenient(
    normalizedEnumField(["shared", "job", "eventsub"], { trim: false }).transform(
      (value) => value ?? "job"
    ),
    "只能是 shared/job/eventsub",
    "job"
  ),

  // ── 第三批：stream-status / sync-user-follows 殘餘 ──────────────
  // jitter：非法退預設仍保有錯峰，0=關閉合法。
  STREAM_STATUS_CRON_JITTER_MAX_MS: lenient(
    numericField(5000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    5000
  ),
  SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS: lenient(
    numericField(5000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT,
    5000
  ),
  // NaN 會讓 ageMs > NaN 永遠 false、陳舊狀態永遠算新鮮，且原本無
  // fallback，嚴格（同 STREAM_TRANSITION_GRACE_MS）；0=永遠不新鮮合法。
  STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS: strict(
    numericField(2 * 60 * 1000, { min: 0 }),
    NON_NEGATIVE_HINT
  ),
  // 預設依 NODE_ENV（production=2、其餘=4），未設/非法回 undefined
  // 由呼叫端套用；floor 與現行 worker 數一致（2.9 本來就只有 2 個）。
  STREAM_STATUS_CONCURRENCY_LIMIT: lenient(
    optionalNumericField({ min: 1 }).transform((value) =>
      value === undefined ? undefined : Math.floor(value)
    ),
    "必須是 >= 1 的數字",
    undefined,
    "依環境決定的預設（production=2、其餘=4）"
  ),

  // ── 摘要刷新佇列（NaN/0 會讓 timer 忙碌迴圈、批次永不刷新或
  // 無限迴圈、p-limit throw，嚴格；MAX_ATTEMPTS 原本有 fallback 寬鬆）──
  SUMMARY_REFRESH_DEBOUNCE_MS: strict(
    numericField(30000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  LIVE_STATUS_REFRESH_DEBOUNCE_MS: strict(
    numericField(20000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  // min 1+floor：0/負數會讓 for (i += batchSize) 無限迴圈卡死 process。
  SUMMARY_REFRESH_BATCH_SIZE: strict(
    numericField(50, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字"
  ),
  // min 0：0 今天經呼叫端 Math.max(1, …) 夾成 1 合法；floor 擋 2.5
  // 讓 p-limit 在 id 移入 inFlight 後才 throw。
  SUMMARY_REFRESH_CONCURRENCY: strict(
    numericField(4, { min: 0 }).transform((value) => Math.floor(value)),
    NON_NEGATIVE_HINT
  ),
  SUMMARY_REFRESH_MAX_ATTEMPTS: lenient(
    numericField(3, { min: 1 }).transform((value) => Math.floor(value)),
    "必須是 >= 1 的數字",
    3
  ),

  // ── viewer 訊息緩衝 / watch-time ────────────────────────────────
  // 原本 parseInt 且 <50 退 3000，寬鬆保留；"100abc" 以前 parseInt=100，
  // 現在退預設並警告。
  VIEWER_MESSAGE_BUFFER_MAX: lenient(
    numericField(3000, { min: 50 }).transform((value) => Math.floor(value)),
    "必須是 >= 50 的數字",
    3000
  ),
  // 會經 room 進 SQL LIMIT ::integer，超過 int4 每輪補撈都失敗，設上限。
  WATCH_TIME_PENDING_MAX: lenient(
    numericField(5000, { min: 1, max: 2147483647 }).transform((value) => Math.floor(value)),
    "必須是 1–2147483647 的數字",
    5000
  ),
  // 原本 parseInt（"60000ms" 可用）且 DB 有 ON CONFLICT 第二層去重，
  // 寬鬆退預設；呼叫端 Math.max(60000, …) 下限保留。
  VIEWER_MESSAGE_DEDUP_TTL_MS: lenient(
    numericField(15 * 60 * 1000, { min: 0 }),
    NON_NEGATIVE_HINT,
    15 * 60 * 1000
  ),
  // 只收 true/false（現行 === "true" 語意）；debug 旗標打錯退 false
  // 並警告，不擋啟動、也不放寬大小寫改變 TRUE 的現行語意。
  WATCH_TIME_DEBUG_LOGS: lenient(booleanField(), BOOLEAN_HINT, false),
  // 0=每輪採樣是合法用法（stream-status 有 <=1 分支），只擋負數/非數字。
  STREAM_METRIC_SAMPLE_MINUTES: lenient(numericField(10, { min: 0 }), NON_NEGATIVE_HINT, 10),

  // ── 字串 identity/path（格式不驗，比照 REDIS_URL；純空白視同
  // 未設是唯一語意差異）────────────────────────────────────────────────
  EVENTSUB_CALLBACK_URL: strict(z.string().optional(), "字串"),
  EXPORT_STORAGE_PATH: strict(
    z.union([z.undefined(), z.string()]).transform((value) => value ?? "./exports"),
    "字串"
  ),
  // 預設（cwd/tmp/...）與隨機產生分別留在呼叫端，未設回 undefined。
  FOLLOW_SYNC_STATE_PATH: strict(z.string().optional(), "字串"),
  // 心跳 WAL 路徑，未設時用 FOLLOW_SYNC_STATE_PATH 同目錄或 cwd/tmp。
  HEARTBEAT_BUFFER_STATE_PATH: strict(z.string().optional(), "字串"),
  INSTANCE_ID: strict(z.string().optional(), "字串"),

  // ── revenue Twurple client 快取（與 Claude 辯論後改寬鬆，
  // 推翻 strict 建議）────────────────────────────────────────────
  // TTL/MAX 非法（NaN）只讓快取永不過期/上限失效，不弄壞同步功能；
  // Infinity 今天等於永不過期、負數等同立即過期，strict 會擋下今天
  // 能運作的值並可能擋部署。寬鬆退預設+警告：非法值改用合理預設，
  // 0 保留（立即過期/不保留 client）；MAX 小數不 floor，size 比較
  // 與現行等價。純空白由 normalizeRaw 視同未設（以前 Number(" ")=0）。
  REVENUE_TWURPLE_CLIENT_TTL_MS: lenient(
    numericField(15 * 60 * 1000, { min: 0 }),
    NON_NEGATIVE_HINT,
    15 * 60 * 1000
  ),
  REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: lenient(
    numericField(200, { min: 0 }),
    NON_NEGATIVE_HINT,
    200
  ),
  // 原本呼叫端 finite>0 退 300000，寬鬆保留；補 TIMER_MAX 上限，
  // 超大值以前 setInterval 溢位成約 1ms 忙碌迴圈，現在退預設+警告。
  REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS: lenient(
    numericField(5 * 60 * 1000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT,
    5 * 60 * 1000
  ),

  // ── chat bot ────────────────────────────────────────────────────
  // trim 在 schema 做（呼叫端以前 ?.trim()||null，語意等價且可測）；
  // 未設/純空白回 undefined，呼叫端轉 null 表示停用聊天監聽。
  TWITCH_CHAT_BOT_STREAMER_ID: strict(
    z.union([z.undefined(), z.string().transform((value) => value.trim())]),
    "字串"
  ),
  // 只收小寫 true（現行 === "true" 語意）；TRUE/1/yes 今天是 false
  // （安全方向），寬鬆退 false+警告。strict 會讓 production 設了
  // 今天被忽略的無效值就啟動失敗，風險不對稱。NODE_ENV 檢查留呼叫端。
  TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN: lenient(booleanField(), BOOLEAN_HINT, false),

  // ── 待使用者拍板項的工程準備與已定案預設（2026-12-27 定案，
  // 見 docs/technical/pending-decisions.md）。
  // 主動告警預設開（log 通道；webhook 另設 ALERT_WEBHOOK_URL），
  // 明寫 ALERT_ENABLED=false 才關。webhook URL 在此驗證 https，
  // 部署換版前預檢就會擋下寫錯的 URL，不等啟動後才崩。
  // exchange secret 預設不強制（啟用順序見文件，先兩邊設好
  // secret 才開 REQUIRED）；session 絕對上限 30 天、保留天數
  // 365/90 天、孤兒頻道清除預設啟用（設 0 或 false 可關）。
  ALERT_ENABLED: strict(booleanField(true), BOOLEAN_HINT),
  ALERT_WEBHOOK_URL: strict(httpsUrlField(), "https URL 字串"),
  ALERT_EVALUATION_INTERVAL_MS: strict(
    numericField(5 * 60 * 1000, { positive: true, max: TIMER_MAX_MS }),
    POSITIVE_HINT
  ),
  ALERT_COOLDOWN_MS: strict(
    numericField(60 * 60 * 1000, { min: 0, max: TIMER_MAX_MS }),
    NON_NEGATIVE_HINT
  ),
  ALERT_JOB_CONSECUTIVE_FAILURES: strict(
    numericField(3, { min: 1 }).pipe(z.number().int("必須是整數")),
    "必須是 >= 1 的整數"
  ),
  EXCHANGE_CLIENT_IP_SECRET_REQUIRED: strict(booleanField(), BOOLEAN_HINT),
  // 進 SQL make_interval(days => …)：必須整數，0.5 會讓登入/換發全失敗。
  // 未設預設 30 天，0 = 停用（schema 內轉 undefined）。
  SESSION_ABSOLUTE_MAX_DAYS: strict(
    retentionDaysField(30, 3650),
    "必須是 0–3650 的整數（0 = 停用）"
  ),
  // 未設預設 365 天，0 = 停用。
  CHEER_IDENTITY_RETENTION_DAYS: strict(
    retentionDaysField(365, 36500),
    "必須是 0–36500 的整數（0 = 停用）"
  ),
  // 未設預設 90 天，0 = 停用。
  PRIVACY_AUDIT_IP_RETENTION_DAYS: strict(
    retentionDaysField(90, 36500),
    "必須是 0–36500 的整數（0 = 停用）"
  ),
  // 未設預設啟用，false 關閉。
  ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS: strict(booleanField(true), BOOLEAN_HINT),
  // 未設預設啟用，false 關閉。關閉只停止後續匿名化，不還原已處理者。
  ACCOUNT_DELETION_ANONYMIZE_CHANNELS: strict(booleanField(true), BOOLEAN_HINT),

  // ── Twitch 憑證與 cron 表達式，字串直通 ──────────────
  // 未設/空/純空白回 undefined，預設與必填語意留呼叫端（cron 預設在
  // 各 job、production 必填在 env.ts）。純空白 cron 以前在 jobs/index
  // 預檢就聚合 throw 擋啟動，現在視同未設用預設——刻意反轉：空白
  // 等同 compose 留空變數，不該讓部署起不來（與其他欄位一致）。
  // cron 語法由 jobs/index 啟動預檢，schema 不驗。
  TWITCH_CLIENT_ID: strict(z.string().optional(), "字串"),
  TWITCH_CLIENT_SECRET: strict(z.string().optional(), "字串"),
  AGGREGATE_DAILY_MESSAGES_CRON: strict(
    z.string().optional(),
    "cron 表達式（語法由 jobs/index 預檢）"
  ),
  CHECK_LIVE_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  CHANNEL_STATS_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  CLEANUP_HEARTBEAT_DEDUP_CRON: strict(
    z.string().optional(),
    "cron 表達式（語法由 jobs/index 預檢）"
  ),
  DATA_RETENTION_CRON_EXPRESSION: strict(
    z.string().optional(),
    "cron 表達式（語法由 jobs/index 預檢）"
  ),
  STREAM_STATUS_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  SYNC_SUBSCRIPTIONS_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  SYNC_FOLLOWS_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  UPDATE_LIVE_STATUS_CRON: strict(z.string().optional(), "cron 表達式（語法由 jobs/index 預檢）"),
  WATCH_TIME_RECONCILIATION_CRON: strict(
    z.string().optional(),
    "cron 表達式（語法由 jobs/index 預檢）"
  ),
} as const;

export type EnvKey = keyof typeof FIELDS;
export type EnvValue<K extends EnvKey> = z.infer<(typeof FIELDS)[K]["schema"]>;

/** 本批已集中宣告的變數清單（供防退化掃描測試使用）。 */
export const ENV_SCHEMA_KEYS = Object.keys(FIELDS) as EnvKey[];

function normalizeRaw(raw: string | undefined): string | undefined {
  // 空字串/純空白視同未設（慣例）；z.coerce.number 會把 "" 變 0，必須先濾掉。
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
  if ("lenientFallback" in field) {
    return field.lenientFallback as EnvValue<K>;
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
    if ("lenientFallback" in field) {
      const label = field.fallbackLabel ?? `預設值 ${String(field.lenientFallback)}`;
      warnings.push(`[backend/env] ${formatIssue(key, field, result.error)}，已退回${label}。`);
    } else {
      errors.push(formatIssue(key, field, result.error));
    }
  }

  // EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true 時 production
  // 未設 secret 直接 fail-fast。放 validateEnv（db/prisma import 時也
  // 呼叫）而非 env.ts：deploy 換版前預檢只載入 db/prisma，放 env.ts
  // 會等舊容器被換掉才崩。預設 false 維持現行 warn，不掛現行部署；
  // 啟用順序見 docs/technical/pending-decisions.md（先兩邊設 secret 再開此旗標）。
  if (
    source.NODE_ENV === "production" &&
    normalizeRaw(source.EXCHANGE_CLIENT_IP_SECRET_REQUIRED) === "true" &&
    !normalizeRaw(source.EXCHANGE_CLIENT_IP_SECRET)
  ) {
    errors.push(
      "EXCHANGE_CLIENT_IP_SECRET 未設定（EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true 時 production 必填）"
    );
  }

  if (errors.length > 0) {
    throw new Error(`[backend/env] 環境變數驗證失敗，請修正後重新啟動：\n- ${errors.join("\n- ")}`);
  }
  return warnings;
}
