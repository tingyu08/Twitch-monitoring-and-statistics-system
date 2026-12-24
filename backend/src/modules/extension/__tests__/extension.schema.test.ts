/**
 * 第 6 輪審查 BY：heartbeat schema 的 timestamp / channelName 上限與格式。
 */
import { heartbeatSchema } from "../extension.schema";

const parse = (body: Record<string, unknown>) => heartbeatSchema.body.safeParse(body);

const valid = {
  channelName: "somechannel",
  timestamp: "2026-03-01T00:00:00.000Z",
  duration: 30,
};

describe("heartbeatSchema", () => {
  it("accepts what the real extension sends (toISOString)", () => {
    expect(parse({ ...valid, timestamp: new Date().toISOString() }).success).toBe(true);
  });

  it("accepts ISO 8601 with offset or without milliseconds", () => {
    expect(parse({ ...valid, timestamp: "2026-03-01T08:00:00+08:00" }).success).toBe(true);
    expect(parse({ ...valid, timestamp: "2026-03-01T00:00:00Z" }).success).toBe(true);
  });

  it("rejects non-ISO but Date-parsable timestamps", () => {
    expect(parse({ ...valid, timestamp: "March 1, 2026" }).success).toBe(false);
    expect(parse({ ...valid, timestamp: "1772323200000" }).success).toBe(false);
  });

  it("rejects overlong timestamps", () => {
    const longFraction = `2026-03-01T00:00:00.${"0".repeat(5000)}Z`;
    expect(parse({ ...valid, timestamp: longFraction }).success).toBe(false);
    // 剛好超過 40 字元也擋
    const just41 = `2026-03-01T00:00:00.${"0".repeat(20)}Z`;
    expect(just41.length).toBe(41);
    expect(parse({ ...valid, timestamp: just41 }).success).toBe(false);
  });

  it("accepts legal Twitch logins, including underscores and short legacy names", () => {
    for (const name of ["a", "abc", "some_channel", "_under_", "User_123", "a".repeat(25)]) {
      expect(parse({ ...valid, channelName: name }).success).toBe(true);
    }
  });

  it("rejects channel names that cannot be Twitch logins", () => {
    for (const name of ["", "a".repeat(26), "bad-name", "has space", "x/y", "名稱", "a.b"]) {
      expect(parse({ ...valid, channelName: name }).success).toBe(false);
    }
  });

  // 第 6 輪審查 EW：sentAt optional，合法 ISO 通過、超長/非 ISO 被拒
  it("accepts optional sentAt and rejects malformed sentAt (review-r6-EW)", () => {
    expect(parse({ ...valid }).success).toBe(true);
    expect(parse({ ...valid, sentAt: new Date().toISOString() }).success).toBe(true);
    expect(parse({ ...valid, sentAt: "March 1, 2026" }).success).toBe(false);
    expect(parse({ ...valid, sentAt: `2026-03-01T00:00:00.${"0".repeat(20)}Z` }).success).toBe(
      false
    );
  });
});
