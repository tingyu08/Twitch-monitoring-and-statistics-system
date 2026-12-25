/**
 * @jest-environment node
 *
 * 第 6 輪審查 XW：型別化錯誤回應 helper。用真 NextResponse 驗 body/status/
 * headers 與 cookies 可變性（logout 清 cookie 依賴）；型別約束以
 * @ts-expect-error 鎖定——若登記表/品牌型別被放寬成 string，tsc 會因
 * expect-error 未觸發而紅。
 */
import { errorResponse, parseUpstreamErrorCode } from "../error-response";

describe("errorResponse (XW)", () => {
  it("回 { error, code } body、指定 status 與預設 no-store", async () => {
    const response = errorResponse(502, "BAD_GATEWAY", "Backend URL is not configured");
    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    await expect(response.json()).resolves.toEqual({
      error: "Backend URL is not configured",
      code: "BAD_GATEWAY",
    });
  });

  it("retryAfter 附加 Retry-After 且不蓋掉固定 no-store", () => {
    const response = errorResponse(429, "RATE_LIMITED", "Too many requests", {
      retryAfter: "30",
    });
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  it.each([{ retryAfter: null }, { retryAfter: undefined }, { retryAfter: "" }, {}])(
    "retryAfter 為 %p 時不帶 Retry-After",
    (options) => {
      const response = errorResponse(429, "RATE_LIMITED", "Too many requests", options);
      expect(response.headers.get("Retry-After")).toBeNull();
    }
  );

  it("回傳後仍可 cookies.set（logout 清 cookie 路徑）", () => {
    const response = errorResponse(502, "BAD_GATEWAY", "Backend logout failed; will retry");
    response.cookies.set("auth_token", "", { expires: new Date(0), path: "/" });
    expect(response.headers.get("set-cookie")).toContain("auth_token=");
  });

  it("接受 parseUpstreamErrorCode 驗證過的透傳 code", async () => {
    const code = parseUpstreamErrorCode({ code: "AUTH_TOKEN_INVALIDATED" });
    expect(code).not.toBeNull();
    const response = errorResponse(401, code ?? "UNAUTHORIZED", "Unauthorized");
    await expect(response.json()).resolves.toEqual({
      error: "Unauthorized",
      code: "AUTH_TOKEN_INVALIDATED",
    });
  });
});

describe("parseUpstreamErrorCode (XW)", () => {
  it.each([
    ["AUTH_TOKEN_INVALIDATED", "AUTH_TOKEN_INVALIDATED"],
    ["A", "A"],
    ["A1_B2", "A1_B2"],
    ["A".repeat(64), "A".repeat(64)],
  ])("合法 SCREAMING_SNAKE %s 原樣通過", (input, expected) => {
    expect(parseUpstreamErrorCode({ code: input })).toBe(expected);
  });

  it.each([
    ["小寫", "unauthorized"],
    ["混合大小寫", "Unauthorized"],
    ["數字開頭", "401_UNAUTHORIZED"],
    ["底線開頭", "_UNAUTHORIZED"],
    ["含連字號", "BAD-GATEWAY"],
    ["含空白", "BAD GATEWAY"],
    ["空字串", ""],
    ["超長 65 字元", "A".repeat(65)],
  ])("%s 回 null", (_label, input) => {
    expect(parseUpstreamErrorCode({ code: input })).toBeNull();
  });

  it.each([[undefined], [null], [401], ["UNAUTHORIZED"], [{}], [{ code: 401 }], [{ code: null }]])(
    "body 形狀不符 %p 回 null",
    (input) => {
      expect(parseUpstreamErrorCode(input)).toBeNull();
    }
  );
});

// 型別約束鎖定（不執行，只給 tsc/ts-jest 檢查）：
// 若下列任一行不再報錯，@ts-expect-error 會反過來讓型別檢查失敗。
function typeLevelChecks(dynamicCode: string): void {
  // @ts-expect-error 未登記的 code 字面量不可直接用，須先登記進 KnownErrorCode
  errorResponse(502, "NOT_A_REGISTERED_CODE", "x");
  // @ts-expect-error 裸 string（未經 parseUpstreamErrorCode 驗證）不可當 code
  errorResponse(401, dynamicCode, "x");
  // @ts-expect-error 成功 status 不可走錯誤 helper
  errorResponse(200, "BAD_GATEWAY", "x");
  // @ts-expect-error code 不可省略/undefined（XI 統一格式）
  errorResponse(500, undefined, "x");
  // @ts-expect-error code 與 message 對調（message 不是登記表 code）
  errorResponse(502, "Backend URL is not configured", "BAD_GATEWAY");
}
void typeLevelChecks;
