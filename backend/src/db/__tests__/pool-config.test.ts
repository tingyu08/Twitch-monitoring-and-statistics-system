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
      max: 20,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: POOL_DEFAULTS.idleTimeoutMillis,
    });
  });

  it("falls back to defaults for invalid values", () => {
    for (const bad of ["0", "-5", "abc", "1.5", "", "  ", "10ms"]) {
      expect(
        resolvePoolConfig({ DB_POOL_MAX: bad, DB_POOL_TIMEOUT_MS: bad })
      ).toEqual(POOL_DEFAULTS);
    }
  });
});
