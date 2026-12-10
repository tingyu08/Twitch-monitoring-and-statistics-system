import { shouldSkipApiRateLimit } from "../rate-limit-store";

// 第 1 輪審查 #7：apiLimiter 掛在 "/api" 之下，skip 裡的 req.path 已被剝掉
// "/api" 前綴。舊寫法 req.path.startsWith("/api/health") 永遠比對不到。
describe("shouldSkipApiRateLimit", () => {
  it("skips the root and health endpoints", () => {
    expect(shouldSkipApiRateLimit("/")).toBe(true);
    expect(shouldSkipApiRateLimit("/health")).toBe(true);
    expect(shouldSkipApiRateLimit("/health/db")).toBe(true);
  });

  it("skips extension routes, which have their own limiters", () => {
    expect(shouldSkipApiRateLimit("/extension/heartbeat")).toBe(true);
    expect(shouldSkipApiRateLimit("/extension/auth-token")).toBe(true);
    expect(shouldSkipApiRateLimit("/sync/heartbeat")).toBe(true);
    expect(shouldSkipApiRateLimit("/sync/auth-token")).toBe(true);
  });

  it("does not skip other API routes", () => {
    expect(shouldSkipApiRateLimit("/viewer/stats")).toBe(false);
    expect(shouldSkipApiRateLimit("/auth/me")).toBe(false);
    expect(shouldSkipApiRateLimit("/extensionx/heartbeat")).toBe(false);
  });
});
