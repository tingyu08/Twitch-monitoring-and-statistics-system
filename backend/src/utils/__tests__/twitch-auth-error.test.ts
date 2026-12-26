import { isAuthError } from "../twitch-auth-error";

describe("isAuthError", () => {
  it("Twurple token 錯誤型別名為真（無 statusCode）", () => {
    const invalid = new Error("x");
    invalid.name = "InvalidTokenError";
    expect(isAuthError(invalid)).toBe(true);
    const wrongType = new Error("x");
    wrongType.name = "InvalidTokenTypeError";
    expect(isAuthError(wrongType)).toBe(true);
  });

  it("statusCode 400/401 為真", () => {
    expect(isAuthError(Object.assign(new Error("x"), { statusCode: 400 }))).toBe(true);
    expect(isAuthError(Object.assign(new Error("x"), { statusCode: 401 }))).toBe(true);
  });

  it("message 含 unauthorized/401 字樣但狀態碼非 auth 為假（不看文案）", () => {
    expect(
      isAuthError(
        Object.assign(new Error("GET https://api.twitch.tv/... 401 unauthorized"), {
          name: "HttpStatusCodeError",
          statusCode: 503,
        })
      )
    ).toBe(false);
    expect(isAuthError(new Error("invalid token"))).toBe(false);
    expect(isAuthError(null)).toBe(false);
    expect(isAuthError("unauthorized")).toBe(false);
    expect(isAuthError(undefined)).toBe(false);
  });
});
