/**
 * Tests for src/config/env-schema.ts（WA / ARC-5）
 *
 * readEnv/validateEnv 是純函式（source 可注入），不碰 process.env。
 * 預設值對照表寫死在此，改預設必須同步改這裡，避免悄悄漂移。
 */

import { ENV_SCHEMA_KEYS, readEnv, validateEnv, type EnvKey } from "../env-schema";

describe("env-schema defaults (WA)", () => {
  // 未設時的預設值，逐一對照 WA 遷移前的現行行為。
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
    PRISMA_KEEP_ALIVE_MINUTES: 5,
    PRISMA_KEEP_ALIVE_TIMEOUT_MS: 15000,
    TWITCH_OAUTH_TIMEOUT_MS: 20000,
    TWITCH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS: undefined,
    TWITCH_OAUTH_MAX_ATTEMPTS: 3,
    TWITCH_OAUTH_RETRY_BASE_DELAY_MS: 400,
    REVENUE_SYNC_TIMEOUT: 25000,
    EXPORT_EXPIRY_HOURS: 24,
    VIEWER_AUTH_SNAPSHOT_TTL_SECONDS: 60,
    STREAM_TRANSITION_GRACE_MS: 3 * 60 * 1000,
    DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE: 3000,
    STREAM_METRIC_RAW_RETENTION_DAYS: 30,
    STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE: 2000,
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
