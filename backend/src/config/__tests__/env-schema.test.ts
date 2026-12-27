/**
 * Tests for src/config/env-schema.ts
 *
 * readEnv/validateEnv 是純函式（source 可注入），不碰 process.env。
 * 預設值對照表寫死在此，改預設必須同步改這裡，避免悄悄漂移。
 */

import { ENV_SCHEMA_KEYS, readEnv, validateEnv, type EnvKey } from "../env-schema";

describe("env-schema defaults (WA/WM/XX/YF)", () => {
  // 未設時的預設值，逐一對照遷移前的現行行為。
  const DEFAULTS: Record<EnvKey, unknown> = {
    PORT: 4000,
    CHANNEL_UPDATE_DEBOUNCE_MS: 800,
    MAX_PENDING_CHANNEL_UPDATES: 5000,
    ENABLE_MONITORING: false,
    ENABLE_DISTRIBUTED_MODE: false,
    EVENTSUB_ENABLED: false,
    EVENTSUB_RECONCILE_INTERVAL_MS: 30 * 60 * 1000,
    REDIS_URL: undefined,
    REDIS_URI: undefined,
    REDIS_CONNECTION_STRING: undefined,
    REDIS_FAILURE_THRESHOLD: 5,
    REDIS_CIRCUIT_BREAKER_MS: 30000,
    JOB_WRITE_GAP_MS: 0,
    JOB_BULK_DELETE_WRITE_GAP_MS: 300,
    JOB_WRITE_GUARD_MODE: "keyed",
    JOB_WRITE_GUARD_KEY_RETENTION_MS: 600000,
    JOB_WRITE_GUARD_KEY_CLEANUP_TRIGGER_SIZE: 200,
    // 保留「有沒有設」語意，預設由 memory-thresholds 套用。
    MEMORY_WARNING_MB: undefined,
    MEMORY_CRITICAL_MB: undefined,
    MEMORY_MAX_MB: undefined,
    MEMORY_GC_TRIGGER_MB: 380,
    MEMORY_HEAP_WARNING_RATIO: 0.8,
    MEMORY_HEAP_CRITICAL_RATIO: 0.9,
    MEMORY_CRITICAL_CONFIRM_CHECKS: 2,
    MEMORY_CRITICAL_COOLDOWN_MS: 5 * 60 * 1000,
    SLOW_QUERY_THRESHOLD_MS: 1000,
    SLOW_QUERY_LOG_THROTTLE_MS: 120000,
    SLOW_QUERY_LOG_STATE_TTL_MS: undefined,
    SLOW_QUERY_TOP_N: 0,
    SLOW_QUERY_TOP_N_WINDOW_MS: undefined,
    SLOW_QUERY_LOG_STATE_MAX_ENTRIES: 5000,
    SLOW_QUERY_AGGREGATE_MAX_ENTRIES: 5000,
    SLOW_QUERY_LOG_IGNORE: undefined,
    PERF_METRICS_HISTORY_SIZE: 1000,
    PERF_SUMMARY_LOG_INTERVAL_MS: 10 * 60 * 1000,
    PRISMA_KEEP_ALIVE_MINUTES: 5,
    PRISMA_KEEP_ALIVE_TIMEOUT_MS: 15000,
    TWITCH_OAUTH_TIMEOUT_MS: 20000,
    TWITCH_OAUTH_MAX_ATTEMPTS: 3,
    TWITCH_OAUTH_RETRY_BASE_DELAY_MS: 400,
    CONSENT_MODE: "explicit",
    REVENUE_SYNC_TIMEOUT: 25000,
    EXPORT_EXPIRY_HOURS: 24,
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS: 60,
    STREAM_TRANSITION_GRACE_MS: 3 * 60 * 1000,
    DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE: 3000,
    STREAM_METRIC_RAW_RETENTION_DAYS: 30,
    STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE: 2000,
    // ── 第二批 ──
    HEARTBEAT_FLUSH_INTERVAL_MS: 5000,
    HEARTBEAT_FLUSH_BATCH_SIZE: 200,
    HEARTBEAT_DEDUP_TTL_MS: 5 * 60 * 1000,
    HEARTBEAT_DEDUP_MAX_CACHE_SIZE: 20000,
    HEARTBEAT_DEDUP_CLEANUP_INTERVAL_MS: 60000,
    HEARTBEAT_DAILY_VIEWER_CAP_SECONDS: 90000,
    HEARTBEAT_BUFFER_MAX_SIZE: 5000,
    CHANNEL_ID_CACHE_MAX_SIZE: 5000,
    HEARTBEAT_DEDUP_RETENTION_DAYS: 14,
    HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE: 2000,
    REVENUE_MEMORY_QUEUE_MAX_SIZE: 500,
    REVENUE_QUEUE_MAX_WAITING: 500,
    EXPORT_QUEUE_MAX_WAITING: 200,
    AGGREGATE_DAILY_MESSAGES_CRON_JITTER_MAX_MS: 3000,
    CHANNEL_STATS_CRON_JITTER_MAX_MS: 5000,
    SYNC_SUBSCRIPTIONS_CRON_JITTER_MAX_MS: 8000,
    SYNC_VIDEOS_CRON_JITTER_MAX_MS: 8000,
    UPDATE_LIVE_STATUS_CRON_JITTER_MAX_MS: 3000,
    // 未設回 undefined，dev/prod 預設由 logger 套用。
    LOG_LEVEL: undefined,
    LOG_FORMAT: "text",
    LOG_LEVEL_OVERRIDES: undefined,
    LOG_MUTE_CATEGORIES: undefined,
    CACHE_TTL_MEDIUM_PRESSURE_PERCENT: 60,
    CACHE_TTL_HIGH_PRESSURE_PERCENT: 80,
    CACHE_TTL_MEDIUM_FACTOR: 0.75,
    CACHE_TTL_HIGH_FACTOR: 0.5,
    CACHE_TTL_MIN_SECONDS: 15,
    CACHE_ADAPTIVE_TTL_ENABLED: false,
    CACHE_CLEAR_REDIS_NAMESPACE: false,
    TOKEN_VALIDATION_DELAY_MS: 100,
    TOKENS_NEEDING_REFRESH_LIMIT: 500,
    TOKEN_VALIDATION_CONCURRENCY: undefined,
    ACTIVE_TOKEN_TOUCH_INTERVAL_HOURS: 72,
    JOB_CIRCUIT_BREAKER_FAILURE_THRESHOLD: 3,
    JOB_CIRCUIT_BREAKER_PAUSE_MS: 300000,
    DB_POOL_MAX: 10,
    DB_POOL_TIMEOUT_MS: 4000,
    DB_LOCK_TIMEOUT_MS: 20000,
    DB_JOB_POOL_MAX: 6,
    DB_STATEMENT_TIMEOUT_MS: 60000,
    DB_JOB_STATEMENT_TIMEOUT_MS: 540000,
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60000,
    CHANNEL_UPDATE_MIN_INTERVAL_MS: 15000,
    STREAM_ONLINE_DEBOUNCE_MS: 10 * 60 * 1000,
    STREAM_OFFLINE_DEBOUNCE_MS: 3 * 60 * 1000,
    CHANNEL_INFO_BY_ID_TTL_MS: 30000,
    CHANNEL_INFO_BY_ID_MAX_ENTRIES: 2000,
    EXPORT_STALE_PROCESSING_JOB_TTL_MS: 2 * 60 * 60 * 1000,
    BFF_SLOW_QUERY_THRESHOLD_MS: 2000,
    LIFETIME_UPDATE_MAX_RUNTIME_MS: 20 * 60 * 1000,
    ACCOUNT_DELETION_EXECUTION_CONCURRENCY: 4,
    BACKEND_INSTANCE_COUNT: 1,
    JSON_BODY_LIMIT: "1mb",
    SESSION_WRITE_AUTHORITY: "job",
    // ── 第三批 ──
    STREAM_STATUS_CRON_JITTER_MAX_MS: 5000,
    SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS: 5000,
    STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS: 2 * 60 * 1000,
    // 未設回 undefined，NODE_ENV 預設由 stream-status job 套用。
    STREAM_STATUS_CONCURRENCY_LIMIT: undefined,
    SUMMARY_REFRESH_DEBOUNCE_MS: 30000,
    LIVE_STATUS_REFRESH_DEBOUNCE_MS: 20000,
    SUMMARY_REFRESH_BATCH_SIZE: 50,
    SUMMARY_REFRESH_CONCURRENCY: 4,
    SUMMARY_REFRESH_MAX_ATTEMPTS: 3,
    VIEWER_MESSAGE_BUFFER_MAX: 3000,
    WATCH_TIME_PENDING_MAX: 5000,
    VIEWER_MESSAGE_DEDUP_TTL_MS: 15 * 60 * 1000,
    WATCH_TIME_DEBUG_LOGS: false,
    STREAM_METRIC_SAMPLE_MINUTES: 10,
    EVENTSUB_CALLBACK_URL: undefined,
    EXPORT_STORAGE_PATH: "./exports",
    FOLLOW_SYNC_STATE_PATH: undefined,
    HEARTBEAT_BUFFER_STATE_PATH: undefined,
    INSTANCE_ID: undefined,
    // ── revenue client 快取與 chat bot ──
    REVENUE_TWURPLE_CLIENT_TTL_MS: 15 * 60 * 1000,
    REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: 200,
    REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS: 5 * 60 * 1000,
    TWITCH_CHAT_BOT_STREAMER_ID: undefined,
    TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN: false,
    // ── 告警、session、保留清理與 cron ──
    ALERT_ENABLED: true,
    ALERT_WEBHOOK_URL: undefined,
    ALERT_EVALUATION_INTERVAL_MS: 5 * 60 * 1000,
    ALERT_COOLDOWN_MS: 60 * 60 * 1000,
    ALERT_JOB_CONSECUTIVE_FAILURES: 3,
    EXCHANGE_CLIENT_IP_SECRET_REQUIRED: false,
    SESSION_ABSOLUTE_MAX_DAYS: 30,
    CHEER_IDENTITY_RETENTION_DAYS: 365,
    PRIVACY_AUDIT_IP_RETENTION_DAYS: 90,
    ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS: true,
    ACCOUNT_DELETION_ANONYMIZE_CHANNELS: true,
    TWITCH_CLIENT_ID: undefined,
    TWITCH_CLIENT_SECRET: undefined,
    AGGREGATE_DAILY_MESSAGES_CRON: undefined,
    CHECK_LIVE_CRON: undefined,
    CHANNEL_STATS_CRON: undefined,
    CLEANUP_HEARTBEAT_DEDUP_CRON: undefined,
    DATA_RETENTION_CRON_EXPRESSION: undefined,
    STREAM_STATUS_CRON: undefined,
    SYNC_SUBSCRIPTIONS_CRON: undefined,
    SYNC_FOLLOWS_CRON: undefined,
    UPDATE_LIVE_STATUS_CRON: undefined,
    WATCH_TIME_RECONCILIATION_CRON: undefined,
  };

  it("covers every declared key in the defaults table", () => {
    expect(Object.keys(DEFAULTS).sort()).toEqual([...ENV_SCHEMA_KEYS].sort());
  });

  it.each(Object.entries(DEFAULTS))("%s defaults to %s when unset", (key, expected) => {
    expect(readEnv(key as EnvKey, {})).toEqual(expected);
  });

  it.each(Object.entries(DEFAULTS))("%s treats blank as unset", (key, expected) => {
    expect(readEnv(key as EnvKey, { [key]: "  " })).toEqual(expected);
    expect(readEnv(key as EnvKey, { [key]: "" })).toEqual(expected);
  });

  it("validateEnv passes with no warnings when nothing is set", () => {
    expect(validateEnv({})).toEqual([]);
  });
});

describe("env-schema valid values (WA)", () => {
  it("parses numbers, including 0 where allowed", () => {
    expect(readEnv("PORT", { PORT: "8080" })).toBe(8080);
    expect(readEnv("PORT", { PORT: "0" })).toBe(0);
    expect(readEnv("REDIS_CIRCUIT_BREAKER_MS", { REDIS_CIRCUIT_BREAKER_MS: "0" })).toBe(0);
    expect(readEnv("JOB_WRITE_GAP_MS", { JOB_WRITE_GAP_MS: "0" })).toBe(0);
    expect(readEnv("MEMORY_WARNING_MB", { MEMORY_WARNING_MB: "512" })).toBe(512);
  });

  it("alert defaults on, explicit false turns it off, webhook must be https", () => {
    expect(readEnv("ALERT_ENABLED", {})).toBe(true);
    expect(readEnv("ALERT_ENABLED", { ALERT_ENABLED: "" })).toBe(true);
    expect(readEnv("ALERT_ENABLED", { ALERT_ENABLED: "false" })).toBe(false);
    expect(readEnv("ALERT_WEBHOOK_URL", { ALERT_WEBHOOK_URL: "https://example.com/hook" })).toBe(
      "https://example.com/hook"
    );
    expect(() =>
      readEnv("ALERT_WEBHOOK_URL", { ALERT_WEBHOOK_URL: "http://example.com/hook" })
    ).toThrow();
    expect(() => readEnv("ALERT_WEBHOOK_URL", { ALERT_WEBHOOK_URL: "not-a-url" })).toThrow();
  });

  it("parses booleans strictly", () => {
    expect(readEnv("ENABLE_DISTRIBUTED_MODE", { ENABLE_DISTRIBUTED_MODE: "true" })).toBe(true);
    expect(readEnv("ENABLE_DISTRIBUTED_MODE", { ENABLE_DISTRIBUTED_MODE: "false" })).toBe(false);
  });

  it("parses the guard mode enum", () => {
    expect(readEnv("JOB_WRITE_GUARD_MODE", { JOB_WRITE_GUARD_MODE: "global" })).toBe("global");
  });

  it("passes strings through untouched", () => {
    expect(readEnv("REDIS_URL", { REDIS_URL: "redis://localhost:6379" })).toBe(
      "redis://localhost:6379"
    );
  });

  it("floors lenient batch sizes like the previous dynamic readers", () => {
    expect(
      readEnv("DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE", {
        DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE: "1500.9",
      })
    ).toBe(1500);
  });
});

describe("env-schema strict failures (WA)", () => {
  it.each([
    ["PORT", "abc"],
    ["PORT", "70000"],
    ["PORT", "-1"],
    ["REDIS_FAILURE_THRESHOLD", "five"],
    ["MAX_PENDING_CHANNEL_UPDATES", "NaN"],
    ["MEMORY_WARNING_MB", "0"],
    ["MEMORY_MAX_MB", "350MB"],
    ["EXPORT_EXPIRY_HOURS", "0"],
    ["VIEWER_AUTH_SNAPSHOT_TTL_SECONDS", "0"],
    ["EVENTSUB_RECONCILE_INTERVAL_MS", "0"],
    ["PRISMA_KEEP_ALIVE_TIMEOUT_MS", "-5"],
    ["CHANNEL_UPDATE_DEBOUNCE_MS", "99999999999"],
  ] as const)("%s=%s throws at read time", (key, value) => {
    expect(() => readEnv(key, { [key]: value })).toThrow(key);
  });

  it.each(["1", "yes", "TRUE", "True"])(
    "boolean ENABLE_DISTRIBUTED_MODE=%s is rejected, not silently coerced",
    (value) => {
      expect(() => readEnv("ENABLE_DISTRIBUTED_MODE", { ENABLE_DISTRIBUTED_MODE: value })).toThrow(
        "ENABLE_DISTRIBUTED_MODE"
      );
    }
  );

  it("rejects an unknown guard mode instead of silently using keyed", () => {
    expect(() => readEnv("JOB_WRITE_GUARD_MODE", { JOB_WRITE_GUARD_MODE: "globla" })).toThrow(
      "JOB_WRITE_GUARD_MODE"
    );
  });

  it("validateEnv aggregates all strict errors and never echoes raw values", () => {
    let message = "";
    try {
      validateEnv({ PORT: "secretish-port-value", ENABLE_MONITORING: "yes" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("PORT");
    expect(message).toContain("ENABLE_MONITORING");
    expect(message).not.toContain("secretish-port-value");
  });
});

describe("env-schema lenient fallbacks (WA)", () => {
  it.each([
    ["JOB_WRITE_GAP_MS", "abc", 0],
    ["JOB_BULK_DELETE_WRITE_GAP_MS", "-1", 300],
    ["MEMORY_GC_TRIGGER_MB", "x", 380],
    ["MEMORY_HEAP_WARNING_RATIO", "1", 0.8],
    ["MEMORY_HEAP_CRITICAL_RATIO", "0", 0.9],
    ["MEMORY_CRITICAL_CONFIRM_CHECKS", "0", 2],
    ["DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE", "0", 3000],
    ["STREAM_METRIC_RAW_RETENTION_DAYS", "0.5", 30],
  ] as const)("%s=%s falls back to %s", (key, value, expected) => {
    expect(readEnv(key, { [key]: value })).toBe(expected);
  });

  it("validateEnv returns warnings for lenient fallbacks instead of throwing", () => {
    const warnings = validateEnv({ JOB_WRITE_GAP_MS: "abc", MEMORY_HEAP_WARNING_RATIO: "2" });
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("JOB_WRITE_GAP_MS");
    expect(warnings.join("\n")).toContain("MEMORY_HEAP_WARNING_RATIO");
    expect(warnings.join("\n")).not.toContain("abc");
  });
});

describe("env-schema WM 第二批", () => {
  it("strict heartbeat/queue bounds reject NaN-producing and zero values", () => {
    expect(() =>
      readEnv("HEARTBEAT_BUFFER_MAX_SIZE", { HEARTBEAT_BUFFER_MAX_SIZE: "abc" })
    ).toThrow("HEARTBEAT_BUFFER_MAX_SIZE");
    expect(() =>
      readEnv("HEARTBEAT_BUFFER_MAX_SIZE", { HEARTBEAT_BUFFER_MAX_SIZE: "0" })
    ).toThrow();
    expect(() =>
      readEnv("HEARTBEAT_FLUSH_BATCH_SIZE", { HEARTBEAT_FLUSH_BATCH_SIZE: "0.5" })
    ).toThrow();
    expect(() =>
      readEnv("HEARTBEAT_FLUSH_INTERVAL_MS", { HEARTBEAT_FLUSH_INTERVAL_MS: "999999999" })
    ).toThrow();
    expect(() =>
      readEnv("HEARTBEAT_DAILY_VIEWER_CAP_SECONDS", { HEARTBEAT_DAILY_VIEWER_CAP_SECONDS: "1.5" })
    ).toThrow();
    expect(() =>
      readEnv("HEARTBEAT_DAILY_VIEWER_CAP_SECONDS", {
        HEARTBEAT_DAILY_VIEWER_CAP_SECONDS: "2147483648",
      })
    ).toThrow();
    expect(() => readEnv("EXPORT_QUEUE_MAX_WAITING", { EXPORT_QUEUE_MAX_WAITING: "0" })).toThrow();
    expect(() =>
      readEnv("EXPORT_STALE_PROCESSING_JOB_TTL_MS", { EXPORT_STALE_PROCESSING_JOB_TTL_MS: "2h" })
    ).toThrow();
    // 0 合法（呼叫端 clamp 或關閉語意）不誤擋
    expect(
      readEnv("ACCOUNT_DELETION_EXECUTION_CONCURRENCY", {
        ACCOUNT_DELETION_EXECUTION_CONCURRENCY: "0",
      })
    ).toBe(0);
    expect(readEnv("BACKEND_INSTANCE_COUNT", { BACKEND_INSTANCE_COUNT: "2" })).toBe(2);
  });

  it("JSON_BODY_LIMIT rejects values bytes would misparse", () => {
    expect(readEnv("JSON_BODY_LIMIT", { JSON_BODY_LIMIT: "2mb" })).toBe("2mb");
    expect(readEnv("JSON_BODY_LIMIT", { JSON_BODY_LIMIT: "512kb" })).toBe("512kb");
    expect(readEnv("JSON_BODY_LIMIT", { JSON_BODY_LIMIT: "1048576" })).toBe("1048576");
    for (const bad of ["abc", "1m", " 1mb", "1mb ", "-1mb"]) {
      expect(() => readEnv("JSON_BODY_LIMIT", { JSON_BODY_LIMIT: bad })).toThrow("JSON_BODY_LIMIT");
    }
  });

  it("lenient fields keep previous fallback semantics", () => {
    // jitter 非法退預設（錯峰仍在），0=關閉合法
    expect(
      readEnv("CHANNEL_STATS_CRON_JITTER_MAX_MS", { CHANNEL_STATS_CRON_JITTER_MAX_MS: "abc" })
    ).toBe(5000);
    expect(
      readEnv("CHANNEL_STATS_CRON_JITTER_MAX_MS", { CHANNEL_STATS_CRON_JITTER_MAX_MS: "0" })
    ).toBe(0);
    // cache 百分比 >100 合法（關閉該級）、factor =1 合法、>1 退預設
    expect(
      readEnv("CACHE_TTL_MEDIUM_PRESSURE_PERCENT", { CACHE_TTL_MEDIUM_PRESSURE_PERCENT: "150" })
    ).toBe(150);
    expect(readEnv("CACHE_TTL_MEDIUM_FACTOR", { CACHE_TTL_MEDIUM_FACTOR: "1" })).toBe(1);
    expect(readEnv("CACHE_TTL_MEDIUM_FACTOR", { CACHE_TTL_MEDIUM_FACTOR: "1.5" })).toBe(0.75);
    // 大小寫布林：TRUE 照舊可用，yes 退 false（不 fail-fast）
    expect(readEnv("CACHE_ADAPTIVE_TTL_ENABLED", { CACHE_ADAPTIVE_TTL_ENABLED: "TRUE" })).toBe(
      true
    );
    expect(readEnv("CACHE_ADAPTIVE_TTL_ENABLED", { CACHE_ADAPTIVE_TTL_ENABLED: "yes" })).toBe(
      false
    );
    expect(readEnv("CACHE_ADAPTIVE_TTL_ENABLED", { CACHE_ADAPTIVE_TTL_ENABLED: " true " })).toBe(
      false
    );
    // LOG_LEVEL 大寫/空白照舊、非法退 undefined；LOG_FORMAT 同理退 text
    expect(readEnv("LOG_LEVEL", { LOG_LEVEL: " WARN " })).toBe("warn");
    expect(readEnv("LOG_LEVEL", { LOG_LEVEL: "verbose" })).toBeUndefined();
    expect(readEnv("LOG_FORMAT", { LOG_FORMAT: "JSON" })).toBe("json");
    expect(readEnv("LOG_FORMAT", { LOG_FORMAT: "yaml" })).toBe("text");
    // SESSION_WRITE_AUTHORITY 只轉小寫不 trim（現行語意）
    expect(readEnv("SESSION_WRITE_AUTHORITY", { SESSION_WRITE_AUTHORITY: "SHARED" })).toBe(
      "shared"
    );
    expect(readEnv("SESSION_WRITE_AUTHORITY", { SESSION_WRITE_AUTHORITY: " shared " })).toBe("job");
    // DB_POOL 正整數：1.5 退預設不 floor
    expect(readEnv("DB_POOL_MAX", { DB_POOL_MAX: "1.5" })).toBe(10);
    expect(readEnv("DB_POOL_MAX", { DB_POOL_MAX: "20" })).toBe(20);
    // DB timeout 0 合法（不送參數）；太小（秒當毫秒）/超上限退預設
    expect(readEnv("DB_LOCK_TIMEOUT_MS", { DB_LOCK_TIMEOUT_MS: "0" })).toBe(0);
    expect(readEnv("DB_LOCK_TIMEOUT_MS", { DB_LOCK_TIMEOUT_MS: "30" })).toBe(20000);
    expect(readEnv("DB_LOCK_TIMEOUT_MS", { DB_LOCK_TIMEOUT_MS: "5000" })).toBe(5000);
    expect(readEnv("DB_LOCK_TIMEOUT_MS", { DB_LOCK_TIMEOUT_MS: "2147483648" })).toBe(20000);
    expect(
      readEnv("DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", { DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0" })
    ).toBe(0);
    expect(
      readEnv("DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", { DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "15000" })
    ).toBe(60000);
    expect(
      readEnv("DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", { DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "abc" })
    ).toBe(60000);
    // retention 有限數字直通（0/負數語意由呼叫端 ||14 與 clamp 處理）
    expect(readEnv("HEARTBEAT_DEDUP_RETENTION_DAYS", { HEARTBEAT_DEDUP_RETENTION_DAYS: "0" })).toBe(
      0
    );
    expect(
      readEnv("HEARTBEAT_DEDUP_RETENTION_DAYS", { HEARTBEAT_DEDUP_RETENTION_DAYS: "-5" })
    ).toBe(-5);
    expect(
      readEnv("HEARTBEAT_DEDUP_RETENTION_DAYS", { HEARTBEAT_DEDUP_RETENTION_DAYS: "abc" })
    ).toBe(14);
    // TOKEN_VALIDATION_CONCURRENCY 未設/非法 undefined、合法 floor
    expect(
      readEnv("TOKEN_VALIDATION_CONCURRENCY", { TOKEN_VALIDATION_CONCURRENCY: "undefined" })
    ).toBeUndefined();
    expect(readEnv("TOKEN_VALIDATION_CONCURRENCY", { TOKEN_VALIDATION_CONCURRENCY: "2.9" })).toBe(
      2
    );
  });

  it("validateEnv warns (not throws) for WM lenient fallbacks with labels", () => {
    const warnings = validateEnv({ LOG_LEVEL: "verbose", CACHE_ADAPTIVE_TTL_ENABLED: "yes" });
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("LOG_LEVEL");
    expect(warnings.join("\n")).not.toContain("verbose");
    expect(warnings.join("\n")).not.toContain("預設值 undefined");
  });
});

describe("env-schema XX 第三批", () => {
  it("strict fields reject values that would break timers/queues/freshness", () => {
    // debounce 負數/帶單位：setTimeout 會變 ~1ms 忙碌迴圈
    expect(() =>
      readEnv("SUMMARY_REFRESH_DEBOUNCE_MS", { SUMMARY_REFRESH_DEBOUNCE_MS: "-1" })
    ).toThrow("SUMMARY_REFRESH_DEBOUNCE_MS");
    expect(() =>
      readEnv("LIVE_STATUS_REFRESH_DEBOUNCE_MS", { LIVE_STATUS_REFRESH_DEBOUNCE_MS: "20s" })
    ).toThrow();
    // batch 0/負數：for (i += batchSize) 無限迴圈；0.5 不足 min 1
    expect(() =>
      readEnv("SUMMARY_REFRESH_BATCH_SIZE", { SUMMARY_REFRESH_BATCH_SIZE: "0" })
    ).toThrow();
    expect(() =>
      readEnv("SUMMARY_REFRESH_BATCH_SIZE", { SUMMARY_REFRESH_BATCH_SIZE: "0.5" })
    ).toThrow();
    expect(readEnv("SUMMARY_REFRESH_BATCH_SIZE", { SUMMARY_REFRESH_BATCH_SIZE: "1.9" })).toBe(1);
    // concurrency 0 合法（呼叫端夾成 1）、小數 floor、負數擋下
    expect(readEnv("SUMMARY_REFRESH_CONCURRENCY", { SUMMARY_REFRESH_CONCURRENCY: "0" })).toBe(0);
    expect(readEnv("SUMMARY_REFRESH_CONCURRENCY", { SUMMARY_REFRESH_CONCURRENCY: "2.5" })).toBe(2);
    expect(() =>
      readEnv("SUMMARY_REFRESH_CONCURRENCY", { SUMMARY_REFRESH_CONCURRENCY: "-1" })
    ).toThrow();
    // recent max age NaN 會讓陳舊狀態永遠算新鮮；0 合法（永遠不新鮮）
    expect(() =>
      readEnv("STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS", {
        STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS: "abc",
      })
    ).toThrow();
    expect(
      readEnv("STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS", {
        STREAM_STATUS_RECENT_CHANNEL_STATUS_MAX_AGE_MS: "0",
      })
    ).toBe(0);
    // PORT 小數：以前 parseInt 截斷，現在 validateEnv 就擋
    expect(() => readEnv("PORT", { PORT: "4000.5" })).toThrow("PORT");
  });

  it("lenient fields keep previous fallback semantics", () => {
    // jitter 非法退預設、0=關閉
    expect(
      readEnv("STREAM_STATUS_CRON_JITTER_MAX_MS", { STREAM_STATUS_CRON_JITTER_MAX_MS: "abc" })
    ).toBe(5000);
    expect(
      readEnv("SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS", { SYNC_USER_FOLLOWS_DB_JITTER_MAX_MS: "0" })
    ).toBe(0);
    // concurrency limit 未設/非法 undefined（呼叫端套 NODE_ENV 預設）、floor
    expect(
      readEnv("STREAM_STATUS_CONCURRENCY_LIMIT", { STREAM_STATUS_CONCURRENCY_LIMIT: "0.5" })
    ).toBeUndefined();
    expect(
      readEnv("STREAM_STATUS_CONCURRENCY_LIMIT", { STREAM_STATUS_CONCURRENCY_LIMIT: "2.9" })
    ).toBe(2);
    // max attempts 0 退 3（與舊 Number||3 一致）、負數退 3
    expect(readEnv("SUMMARY_REFRESH_MAX_ATTEMPTS", { SUMMARY_REFRESH_MAX_ATTEMPTS: "0" })).toBe(3);
    expect(readEnv("SUMMARY_REFRESH_MAX_ATTEMPTS", { SUMMARY_REFRESH_MAX_ATTEMPTS: "-2" })).toBe(3);
    // buffer <50 退 3000（舊 parseInt fallback）、"100abc" 不再部分解析
    expect(readEnv("VIEWER_MESSAGE_BUFFER_MAX", { VIEWER_MESSAGE_BUFFER_MAX: "40" })).toBe(3000);
    expect(readEnv("VIEWER_MESSAGE_BUFFER_MAX", { VIEWER_MESSAGE_BUFFER_MAX: "100abc" })).toBe(
      3000
    );
    expect(readEnv("VIEWER_MESSAGE_BUFFER_MAX", { VIEWER_MESSAGE_BUFFER_MAX: "100" })).toBe(100);
    // pending max 超 int4 退預設（會進 LIMIT ::integer）
    expect(readEnv("WATCH_TIME_PENDING_MAX", { WATCH_TIME_PENDING_MAX: "2147483648" })).toBe(5000);
    expect(readEnv("WATCH_TIME_PENDING_MAX", { WATCH_TIME_PENDING_MAX: "0" })).toBe(5000);
    // dedup TTL 帶單位退預設（舊 parseInt 會部分解析，DB 去重為第二層）
    expect(readEnv("VIEWER_MESSAGE_DEDUP_TTL_MS", { VIEWER_MESSAGE_DEDUP_TTL_MS: "60000ms" })).toBe(
      15 * 60 * 1000
    );
    // debug logs 只收 true/false，TRUE 退 false（現行語意）並警告
    expect(readEnv("WATCH_TIME_DEBUG_LOGS", { WATCH_TIME_DEBUG_LOGS: "true" })).toBe(true);
    expect(readEnv("WATCH_TIME_DEBUG_LOGS", { WATCH_TIME_DEBUG_LOGS: "TRUE" })).toBe(false);
    // sample minutes 0=每輪採樣合法保留、負數退 10
    expect(readEnv("STREAM_METRIC_SAMPLE_MINUTES", { STREAM_METRIC_SAMPLE_MINUTES: "0" })).toBe(0);
    expect(readEnv("STREAM_METRIC_SAMPLE_MINUTES", { STREAM_METRIC_SAMPLE_MINUTES: "-5" })).toBe(
      10
    );
  });

  it("string identity/path fields pass through, blank means unset", () => {
    expect(readEnv("EXPORT_STORAGE_PATH", { EXPORT_STORAGE_PATH: "/data/exports" })).toBe(
      "/data/exports"
    );
    expect(readEnv("EXPORT_STORAGE_PATH", { EXPORT_STORAGE_PATH: "  " })).toBe("./exports");
    expect(readEnv("INSTANCE_ID", { INSTANCE_ID: "  " })).toBeUndefined();
    expect(readEnv("EVENTSUB_CALLBACK_URL", { EVENTSUB_CALLBACK_URL: "https://example.com" })).toBe(
      "https://example.com"
    );
    expect(readEnv("FOLLOW_SYNC_STATE_PATH", { FOLLOW_SYNC_STATE_PATH: "/data/state.json" })).toBe(
      "/data/state.json"
    );
  });

  it("validateEnv warns (not throws) for XX lenient fallbacks", () => {
    const warnings = validateEnv({
      WATCH_TIME_DEBUG_LOGS: "TRUE",
      VIEWER_MESSAGE_BUFFER_MAX: "40",
    });
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("WATCH_TIME_DEBUG_LOGS");
    expect(warnings.join("\n")).toContain("VIEWER_MESSAGE_BUFFER_MAX");
  });
});

describe("env-schema YF 最後 5 變數", () => {
  it("revenue twurple cache fields are lenient and keep 0", () => {
    // 合法值照用；0 保留（立即過期/不保留 client）
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS", { REVENUE_TWURPLE_CLIENT_TTL_MS: "60000" })
    ).toBe(60000);
    expect(readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS", { REVENUE_TWURPLE_CLIENT_TTL_MS: "0" })).toBe(
      0
    );
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES", { REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: "0" })
    ).toBe(0);
    // MAX 小數不 floor（size 比較與現行等價）
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES", { REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: "2.5" })
    ).toBe(2.5);
    // 非法退預設不 throw：NaN 以前讓過期/上限失效，Infinity 以前等於永不過期、
    // 負數等同立即過期，現在一律退預設並由 validateEnv 警告
    expect(readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS", { REVENUE_TWURPLE_CLIENT_TTL_MS: "abc" })).toBe(
      15 * 60 * 1000
    );
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS", { REVENUE_TWURPLE_CLIENT_TTL_MS: "Infinity" })
    ).toBe(15 * 60 * 1000);
    expect(readEnv("REVENUE_TWURPLE_CLIENT_TTL_MS", { REVENUE_TWURPLE_CLIENT_TTL_MS: "-1" })).toBe(
      15 * 60 * 1000
    );
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES", { REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: "abc" })
    ).toBe(200);
    expect(
      readEnv("REVENUE_TWURPLE_CLIENT_MAX_ENTRIES", { REVENUE_TWURPLE_CLIENT_MAX_ENTRIES: "-1" })
    ).toBe(200);
  });

  it("cleanup interval keeps old fallback and caps timer overflow", () => {
    const key = "REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS" as const;
    expect(readEnv(key, { [key]: "60000" })).toBe(60000);
    // 舊呼叫端 finite>0 守衛的 fallback 語意
    expect(readEnv(key, { [key]: "0" })).toBe(5 * 60 * 1000);
    expect(readEnv(key, { [key]: "-1" })).toBe(5 * 60 * 1000);
    expect(readEnv(key, { [key]: "abc" })).toBe(5 * 60 * 1000);
    // 超 TIMER_MAX 以前 setInterval 溢位約 1ms，現在退預設；上限本身合法
    expect(readEnv(key, { [key]: "2147483648" })).toBe(5 * 60 * 1000);
    expect(readEnv(key, { [key]: "2147483647" })).toBe(2147483647);
  });

  it("bot streamer id is trimmed in schema, blank means unset", () => {
    expect(readEnv("TWITCH_CHAT_BOT_STREAMER_ID", { TWITCH_CHAT_BOT_STREAMER_ID: " id-1 " })).toBe(
      "id-1"
    );
    expect(
      readEnv("TWITCH_CHAT_BOT_STREAMER_ID", { TWITCH_CHAT_BOT_STREAMER_ID: "  " })
    ).toBeUndefined();
  });

  it("dev allow-any-token only accepts lowercase true, others fall back false", () => {
    const key = "TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN" as const;
    expect(readEnv(key, { [key]: "true" })).toBe(true);
    expect(readEnv(key, { [key]: "false" })).toBe(false);
    // 現行 === "true" 語意：大小寫/帶空白/1 都不是開啟，寬鬆退 false 不擋啟動
    expect(readEnv(key, { [key]: "TRUE" })).toBe(false);
    expect(readEnv(key, { [key]: " true " })).toBe(false);
    expect(readEnv(key, { [key]: "1" })).toBe(false);
  });

  it("validateEnv warns (not throws) for YF lenient fallbacks", () => {
    const warnings = validateEnv({
      REVENUE_TWURPLE_CLIENT_TTL_MS: "abc",
      TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN: "TRUE",
    });
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("REVENUE_TWURPLE_CLIENT_TTL_MS");
    expect(warnings.join("\n")).toContain("TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN");
  });
});

describe("AEX #32 EXCHANGE_CLIENT_IP_SECRET_REQUIRED", () => {
  it("production + REQUIRED=true + secret 未設：validateEnv fail-fast", () => {
    expect(() =>
      validateEnv({ NODE_ENV: "production", EXCHANGE_CLIENT_IP_SECRET_REQUIRED: "true" })
    ).toThrow("EXCHANGE_CLIENT_IP_SECRET 未設定");
  });
  it("預設 false 或已有 secret 或非 production：不擋（現行部署不掛）", () => {
    expect(() => validateEnv({ NODE_ENV: "production" })).not.toThrow();
    expect(() =>
      validateEnv({
        NODE_ENV: "production",
        EXCHANGE_CLIENT_IP_SECRET_REQUIRED: "true",
        EXCHANGE_CLIENT_IP_SECRET: "x".repeat(32),
      })
    ).not.toThrow();
    expect(() =>
      validateEnv({ NODE_ENV: "development", EXCHANGE_CLIENT_IP_SECRET_REQUIRED: "true" })
    ).not.toThrow();
  });
  it("SESSION_ABSOLUTE_MAX_DAYS 小數非法（make_interval 不收小數）", () => {
    expect(() =>
      readEnv("SESSION_ABSOLUTE_MAX_DAYS", { SESSION_ABSOLUTE_MAX_DAYS: "0.5" })
    ).toThrow();
    expect(readEnv("SESSION_ABSOLUTE_MAX_DAYS", { SESSION_ABSOLUTE_MAX_DAYS: "30" })).toBe(30);
  });
  it("定案預設：未設即啟用（30/365/90 天、孤兒清除），0/false 停用", () => {
    expect(readEnv("SESSION_ABSOLUTE_MAX_DAYS", {})).toBe(30);
    expect(readEnv("CHEER_IDENTITY_RETENTION_DAYS", {})).toBe(365);
    expect(readEnv("PRIVACY_AUDIT_IP_RETENTION_DAYS", {})).toBe(90);
    expect(readEnv("ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS", {})).toBe(true);
    expect(readEnv("ACCOUNT_DELETION_ANONYMIZE_CHANNELS", {})).toBe(true);
    // 0 在 schema 內轉 undefined，消費端不需各自判斷
    expect(
      readEnv("SESSION_ABSOLUTE_MAX_DAYS", { SESSION_ABSOLUTE_MAX_DAYS: "0" })
    ).toBeUndefined();
    expect(
      readEnv("CHEER_IDENTITY_RETENTION_DAYS", { CHEER_IDENTITY_RETENTION_DAYS: "0" })
    ).toBeUndefined();
    expect(
      readEnv("PRIVACY_AUDIT_IP_RETENTION_DAYS", { PRIVACY_AUDIT_IP_RETENTION_DAYS: "0" })
    ).toBeUndefined();
    expect(
      readEnv("ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS", {
        ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS: "false",
      })
    ).toBe(false);
    // 留空等同未設（啟用預設），不是停用
    expect(readEnv("CHEER_IDENTITY_RETENTION_DAYS", { CHEER_IDENTITY_RETENTION_DAYS: "" })).toBe(
      365
    );
    expect(() =>
      readEnv("CHEER_IDENTITY_RETENTION_DAYS", { CHEER_IDENTITY_RETENTION_DAYS: "-1" })
    ).toThrow();
  });
});
