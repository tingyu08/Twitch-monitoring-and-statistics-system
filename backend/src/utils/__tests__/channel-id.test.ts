import { CHANNEL_ID_PATTERN, isValidChannelId } from "../channel-id";

describe("isValidChannelId", () => {
  it("accepts uuid, numeric twitch ids and -_ names up to 64 chars", () => {
    expect(isValidChannelId("12345678")).toBe(true);
    expect(isValidChannelId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidChannelId("a_B-9")).toBe(true);
    expect(isValidChannelId("x".repeat(64))).toBe(true);
    expect(isValidChannelId("x")).toBe(true);
  });

  it("rejects empty, overlong and illegal characters", () => {
    expect(isValidChannelId("")).toBe(false);
    expect(isValidChannelId("x".repeat(65))).toBe(false);
    expect(isValidChannelId("a/b")).toBe(false);
    expect(isValidChannelId("a b")).toBe(false);
    expect(isValidChannelId("a.b")).toBe(false);
    expect(isValidChannelId("頻道")).toBe(false);
    expect(isValidChannelId("a\nb")).toBe(false);
  });

  it("rejects non-strings (typeof guard, not just pattern coercion)", () => {
    expect(isValidChannelId(123)).toBe(false);
    expect(isValidChannelId(null)).toBe(false);
    expect(isValidChannelId(undefined)).toBe(false);
    expect(isValidChannelId({})).toBe(false);
    expect(isValidChannelId(["abc"])).toBe(false);
  });

  it("pattern is anchored", () => {
    expect(CHANNEL_ID_PATTERN.test("abc")).toBe(true);
    expect(CHANNEL_ID_PATTERN.test(" abc")).toBe(false);
    expect(CHANNEL_ID_PATTERN.test("abc ")).toBe(false);
  });
});
