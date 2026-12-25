import { renderHook } from "@testing-library/react";

import { useApiErrorMessage } from "../useApiErrorMessage";

// 第 6 輪審查 VV（ERR-4）：code 優先、status 分類次之，未知一律
// generic/status，不顯示後端英文 message。jest.setup 的 next-intl
// mock 讓 t 回傳鍵名，斷言對應到的 error.api 鍵。
describe("useApiErrorMessage (VV ERR-4)", () => {
  function messageFor(error: unknown): string {
    const { result } = renderHook(() => useApiErrorMessage());
    return result.current(error);
  }

  it.each([
    ["RATE_LIMITED", "rateLimited"],
    ["REQUEST_TIMEOUT", "timeout"],
    ["QUERY_TIMEOUT", "timeout"],
    ["SESSION_REFRESH_UNAVAILABLE", "sessionRefreshUnavailable"],
    ["TWITCH_REAUTH_REQUIRED", "twitchReauthRequired"],
  ])("maps code %s to %s", (code, key) => {
    expect(messageFor(Object.assign(new Error("english detail"), { code, status: 500 }))).toBe(key);
  });

  it.each([
    [400, "badRequest"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [408, "timeout"],
    [429, "rateLimited"],
    [500, "serverError"],
    [503, "serverError"],
    [504, "timeout"],
    [418, "generic"],
  ])("falls back to status %s -> %s", (status, key) => {
    expect(messageFor(Object.assign(new Error("english detail"), { status }))).toBe(key);
  });

  it("does not surface unknown backend codes or messages", () => {
    expect(
      messageFor(Object.assign(new Error("Some English backend detail"), { code: "WHATEVER" }))
    ).toBe("generic");
  });

  it("maps fetch TypeError to network", () => {
    expect(messageFor(new TypeError("Failed to fetch"))).toBe("network");
  });

  it.each([null, undefined, "string error", new Error("plain")])("maps %p to generic", (error) => {
    expect(messageFor(error)).toBe("generic");
  });
});
