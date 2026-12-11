import { shouldSkipApiRateLimit, shouldSkipAuthRateLimit } from "../rate-limit-store";

// 第 1 輪審查 #7：apiLimiter 掛在 "/api" 之下，skip 裡的 req.path 已被剝掉
// "/api" 前綴。舊寫法 req.path.startsWith("/api/health") 永遠比對不到。
describe("shouldSkipApiRateLimit", () => {
  it("skips the root and the public health endpoints", () => {
    expect(shouldSkipApiRateLimit("/")).toBe(true);
    expect(shouldSkipApiRateLimit("/health")).toBe(true);
    expect(shouldSkipApiRateLimit("/health/ping")).toBe(true);
  });

  it("does not skip the auth-protected health endpoints (L1)", () => {
    expect(shouldSkipApiRateLimit("/health/detailed")).toBe(false);
    expect(shouldSkipApiRateLimit("/health/listeners")).toBe(false);
    expect(shouldSkipApiRateLimit("/health/distributed")).toBe(false);
    expect(shouldSkipApiRateLimit("/health/db")).toBe(false);
  });

  it("skips extension routes, which have their own limiters", () => {
    expect(shouldSkipApiRateLimit("/extension/heartbeat")).toBe(true);
    expect(shouldSkipApiRateLimit("/extension/auth-token")).toBe(true);
    expect(shouldSkipApiRateLimit("/sync/heartbeat")).toBe(true);
    expect(shouldSkipApiRateLimit("/sync/auth-token")).toBe(true);
  });

  it("skips EventSub webhooks, which are HMAC-verified (review-r5-AN)", () => {
    expect(shouldSkipApiRateLimit("/eventsub")).toBe(true);
    expect(shouldSkipApiRateLimit("/eventsub/callback")).toBe(true);
    expect(shouldSkipApiRateLimit("/eventsubx/callback")).toBe(false);
  });

  it("skips refresh, which has its own viewer-session limiter", () => {
    expect(shouldSkipApiRateLimit("/auth/refresh")).toBe(true);
  });

  // 第 6 輪審查 CH N1：儀表板輪詢端點有專屬 limiter，只跳過完全相符的路徑
  it("skips the polled /viewer/channels endpoint only", () => {
    expect(shouldSkipApiRateLimit("/viewer/channels")).toBe(true);
    expect(shouldSkipApiRateLimit("/viewer/channels/x")).toBe(false);
    expect(shouldSkipApiRateLimit("/viewer/v1/channels/c1/message-stats")).toBe(false);
  });

  it("does not skip other API routes", () => {
    expect(shouldSkipApiRateLimit("/viewer/stats")).toBe(false);
    expect(shouldSkipApiRateLimit("/auth/me")).toBe(false);
    expect(shouldSkipApiRateLimit("/extensionx/heartbeat")).toBe(false);
  });
});


describe("shouldSkipAuthRateLimit", () => {
  it("skips exchange, which has its own limiter", () => {
    expect(shouldSkipAuthRateLimit("/twitch/exchange")).toBe(true);
  });

  it("does not skip login or callback", () => {
    expect(shouldSkipAuthRateLimit("/twitch/login")).toBe(false);
    expect(shouldSkipAuthRateLimit("/twitch/callback")).toBe(false);
  });
});
