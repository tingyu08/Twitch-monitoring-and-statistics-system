/**
 * Tests for pool config resolution (Round 6 review, KR).
 * Invalid env values must fall back to defaults: pg-pool treats
 * NaN/0 connectionTimeoutMillis as "no timeout" (infinite queueing)
 * and negative values as ~1ms (every request times out).
 */
import {
  resolveJobPoolConfig,
  resolvePoolConfig,
  JOB_POOL_DEFAULTS,
  POOL_DEFAULTS,
} from "../pool-config";

describe("resolvePoolConfig", () => {
  it("uses defaults when env is unset", () => {
    expect(resolvePoolConfig({})).toEqual(POOL_DEFAULTS);
  });

  it("accepts valid positive integers", () => {
    expect(resolvePoolConfig({ DB_POOL_MAX: "20", DB_POOL_TIMEOUT_MS: "5000" })).toEqual({
      ...POOL_DEFAULTS,
      max: 20,
      connectionTimeoutMillis: 5000,
    });
  });

  // YU：lock/idle-in-transaction timeout 傳遞、0 = 不送參數、
  // 太小（秒當毫秒）或超 PG int4 上限退預設、keepAlive 固定開
  it("resolves YU statement-layer timeouts", () => {
    expect(POOL_DEFAULTS.lock_timeout).toBe(20000);
    expect(POOL_DEFAULTS.idle_in_transaction_session_timeout).toBe(60000);
    expect(POOL_DEFAULTS.keepAlive).toBe(true);
    expect(
      resolvePoolConfig({ DB_LOCK_TIMEOUT_MS: "0", DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0" })
    ).toMatchObject({ lock_timeout: 0, idle_in_transaction_session_timeout: 0 });
    expect(
      resolvePoolConfig({
        DB_LOCK_TIMEOUT_MS: "5000",
        DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "30000",
      })
    ).toMatchObject({ lock_timeout: 5000, idle_in_transaction_session_timeout: 30000 });
    for (const bad of ["30", "-1", "1.5", "abc", "2147483648"]) {
      expect(resolvePoolConfig({ DB_LOCK_TIMEOUT_MS: bad }).lock_timeout).toBe(20000);
    }
    for (const bad of ["15000", "-1", "abc", "2147483648"]) {
      expect(
        resolvePoolConfig({ DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: bad })
          .idle_in_transaction_session_timeout
      ).toBe(60000);
    }
  });

  // ADP（rescore-2 #10）：statement_timeout 主池 60s、job 池 9 分鐘
  // 與池大小 6；0 = 不送參數；太小（秒當毫秒）退預設；statement
  // 須大於 lock_timeout，否則抬到 lock + 10s。
  it("resolves ADP statement_timeout and job pool", () => {
    expect(POOL_DEFAULTS.statement_timeout).toBe(60000);
    expect(POOL_DEFAULTS.application_name).toBe("twitch-api");
    expect(resolveJobPoolConfig({})).toEqual(JOB_POOL_DEFAULTS);
    expect(JOB_POOL_DEFAULTS.max).toBe(6);
    expect(JOB_POOL_DEFAULTS.statement_timeout).toBe(540000);
    expect(JOB_POOL_DEFAULTS.application_name).toBe("twitch-jobs");
    expect(resolvePoolConfig({ DB_STATEMENT_TIMEOUT_MS: "0" }).statement_timeout).toBe(0);
    expect(
      resolveJobPoolConfig({ DB_JOB_POOL_MAX: "8", DB_JOB_STATEMENT_TIMEOUT_MS: "600000" })
    ).toMatchObject({ max: 8, statement_timeout: 600000 });
    for (const bad of ["60", "-1", "1.5", "abc", "2147483648"]) {
      expect(resolvePoolConfig({ DB_STATEMENT_TIMEOUT_MS: bad }).statement_timeout).toBe(60000);
      expect(resolveJobPoolConfig({ DB_JOB_STATEMENT_TIMEOUT_MS: bad }).statement_timeout).toBe(
        540000
      );
    }
    expect(resolveJobPoolConfig({ DB_JOB_POOL_MAX: "0" }).max).toBe(6);
    // lock 自訂 90s > statement 60s：抬到 100s 保 55P03 分類
    expect(resolvePoolConfig({ DB_LOCK_TIMEOUT_MS: "90000" }).statement_timeout).toBe(100000);
    // lock 設 0（不送參數）不夾
    expect(
      resolvePoolConfig({ DB_LOCK_TIMEOUT_MS: "0", DB_STATEMENT_TIMEOUT_MS: "30000" })
        .statement_timeout
    ).toBe(30000);
  });

  it("falls back to defaults for invalid values", () => {
    for (const bad of ["0", "-5", "abc", "1.5", "", "  ", "10ms"]) {
      expect(resolvePoolConfig({ DB_POOL_MAX: bad, DB_POOL_TIMEOUT_MS: bad })).toEqual(
        POOL_DEFAULTS
      );
    }
  });
});
