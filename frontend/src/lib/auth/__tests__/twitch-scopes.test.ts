/**
 * 釘住前端登入 scope 定義，必須與後端
 * backend/src/utils/twitch-oauth.client.ts 一致，改動時兩邊一起改。
 */
import {
  missingStreamerScopes,
  missingViewerScopes,
  parseTwitchLoginMode,
  twitchScopesForMode,
  TWITCH_BOT_SCOPES,
  TWITCH_LOGIN_SCOPES,
  TWITCH_STREAMER_SCOPES,
  TWITCH_VIEWER_SCOPES,
} from "../twitch-scopes";

describe("twitch scopes by mode", () => {
  it("viewer default requests only user:read:follows", () => {
    expect([...twitchScopesForMode("viewer")]).toEqual(["user:read:follows"]);
  });

  it("streamer adds revenue/settings/bits, bot adds chat:read without chat:edit", () => {
    expect([...twitchScopesForMode("streamer")]).toEqual([
      "user:read:follows",
      "channel:read:subscriptions",
      "channel:manage:broadcast",
      "bits:read",
    ]);
    expect([...twitchScopesForMode("bot")]).toContain("chat:read");
    expect([...twitchScopesForMode("bot")]).not.toContain("chat:edit");
  });

  it("groups and union match backend definition", () => {
    expect([...TWITCH_STREAMER_SCOPES]).toEqual([
      "channel:read:subscriptions",
      "channel:manage:broadcast",
      "bits:read",
    ]);
    expect([...TWITCH_BOT_SCOPES]).toEqual(["chat:read"]);
    expect([...TWITCH_VIEWER_SCOPES]).toEqual(["user:read:follows"]);
    expect([...TWITCH_LOGIN_SCOPES]).toHaveLength(5);
    for (const unused of ["user:read:email", "chat:edit", "whispers:read"]) {
      expect(TWITCH_LOGIN_SCOPES).not.toContain(unused);
    }
  });

  it("unknown mode falls back to viewer; missing streamer scopes detection", () => {
    expect(parseTwitchLoginMode("bot")).toBe("bot");
    expect(parseTwitchLoginMode("evil")).toBe("viewer");
    expect(missingStreamerScopes(["user:read:follows"])).toBe(true);
    // 空陣列表示沒有可用的 token，要提示重新授權，不是未知
    expect(missingStreamerScopes([])).toBe(true);
    expect(missingStreamerScopes([...twitchScopesForMode("streamer")])).toBe(false);
    expect(missingStreamerScopes(null)).toBe(false);
    expect(missingStreamerScopes(undefined)).toBe(false);
  });

  it("missing viewer scopes: no usable token counts, unknown does not", () => {
    expect(missingViewerScopes([])).toBe(true);
    expect(missingViewerScopes([...TWITCH_STREAMER_SCOPES])).toBe(true);
    // 只有觀眾權限就能同步追蹤，不可要求實況主權限
    expect(missingViewerScopes(["user:read:follows"])).toBe(false);
    expect(missingViewerScopes(null)).toBe(false);
    expect(missingViewerScopes(undefined)).toBe(false);
  });
});
