/**
 * 第 2 輪審查 H3：釘住前端登入時請求的 Twitch scope 清單。
 * 後端第 1 輪已縮減成 7 個，但前端登入路由曾經還在要 13 個舊 scope；
 * 這份清單必須與後端 TWITCH_LOGIN_SCOPES（twitch-oauth.client.ts）一致，
 * 改動時兩邊要一起改。
 */
import { TWITCH_LOGIN_SCOPES } from "../twitch-scopes";

describe("TWITCH_LOGIN_SCOPES", () => {
  it("requests exactly the 7 scopes the backend uses, in the same order", () => {
    expect([...TWITCH_LOGIN_SCOPES]).toEqual([
      "user:read:email",
      "channel:read:subscriptions",
      "channel:manage:broadcast",
      "bits:read",
      "chat:read",
      "chat:edit",
      "user:read:follows",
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
    ];
    for (const scope of unused) {
      expect(TWITCH_LOGIN_SCOPES).not.toContain(scope);
    }
  });
});
