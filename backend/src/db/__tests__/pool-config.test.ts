/**
 * Tests for pool config resolution (Round 6 review, KR).
 * Invalid env values must fall back to defaults: pg-pool treats
 * NaN/0 connectionTimeoutMillis as "no timeout" (infinite queueing)
 * and negative values as ~1ms (every request times out).
 */
import { resolvePoolConfig, POOL_DEFAULTS } from "../pool-config";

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

  it("falls back to defaults for invalid values", () => {
    for (const bad of ["0", "-5", "abc", "1.5", "", "  ", "10ms"]) {
      expect(resolvePoolConfig({ DB_POOL_MAX: bad, DB_POOL_TIMEOUT_MS: bad })).toEqual(
        POOL_DEFAULTS
      );
    }
  });
});
