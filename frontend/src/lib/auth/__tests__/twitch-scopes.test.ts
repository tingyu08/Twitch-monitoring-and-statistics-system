/**
 * 第 2 輪審查 H3：釘住前端登入時請求的 Twitch scope 清單。
 * 後端第 1 輪已縮減成 7 個，但前端登入路由曾經還在要 13 個舊 scope；
 * 這份清單必須與後端 TWITCH_LOGIN_SCOPES（twitch-oauth.client.ts）一致，
 * 改動時兩邊要一起改。
 */
import {
  TWITCH_BOT_SCOPES,
  TWITCH_LOGIN_SCOPES,
  TWITCH_STREAMER_SCOPES,
  TWITCH_VIEWER_SCOPES,
} from "../twitch-scopes";

describe("TWITCH_LOGIN_SCOPES", () => {
  // 第 6 輪審查 CR：user:read:email 已移除，剩 6 個。
  it("requests exactly the 6 scopes the backend uses, in the same order", () => {
    expect([...TWITCH_LOGIN_SCOPES]).toEqual([
      "channel:read:subscriptions",
      "channel:manage:broadcast",
      "bits:read",
      "chat:read",
      "chat:edit",
      "user:read:follows",
    ]);
  });

  // AEY（#24）：三組拆分只是工程準備，聯集必須與拆分前完全相同
  it("splits scopes by purpose without changing the login union", () => {
    expect([...TWITCH_STREAMER_SCOPES]).toEqual([
      "channel:read:subscriptions",
      "channel:manage:broadcast",
      "bits:read",
    ]);
    expect([...TWITCH_BOT_SCOPES]).toEqual(["chat:read", "chat:edit"]);
    expect([...TWITCH_VIEWER_SCOPES]).toEqual(["user:read:follows"]);
    expect([...TWITCH_STREAMER_SCOPES, ...TWITCH_BOT_SCOPES, ...TWITCH_VIEWER_SCOPES]).toEqual([
      ...TWITCH_LOGIN_SCOPES,
    ]);
  });

  it("does not request any unused scope", () => {
    const unused = [
      "analytics:read:games",
      "analytics:read:extensions",
      "user:read:subscriptions",
      "user:read:blocked_users",
      "user:manage:blocked_users",
      "whispers:read",
      "user:read:email",
    ];
    for (const scope of unused) {
      expect(TWITCH_LOGIN_SCOPES).not.toContain(scope);
    }
  });
});
