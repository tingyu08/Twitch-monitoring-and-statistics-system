import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { parseTwitchLoginMode, twitchScopesForMode } from "@/lib/auth/twitch-scopes";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";
import { shouldClearAuthCookiesOnLogin } from "@/lib/server/csrf";

function getCookieOptions() {
  const isProd = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProd,
    // OAuth callback 是 top-level navigation，使用 "lax" 即可
    // "none" 會被某些瀏覽器的 third-party cookie 阻擋政策影響
    sameSite: "lax" as const,
    path: "/",
    maxAge: 5 * 60,
  };
}

export async function GET(request: NextRequest) {
  const clientId = process.env.TWITCH_CLIENT_ID || process.env.NEXT_PUBLIC_TWITCH_CLIENT_ID;

  if (!clientId) {
    // 原本無聲導回且參數名用錯（首頁只讀 authError），使用者看不到任何提示。
    // 改成留 server log 並導回 authError=server_config，與 callback 缺設定時一致。
    console.error("[Auth Login] TWITCH_CLIENT_ID is not configured");
    const missingClientIdResponse = NextResponse.redirect(
      new URL("/?authError=server_config", request.url)
    );
    missingClientIdResponse.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
    return missingClientIdResponse;
  }

  // scope 依 mode 請求：預設 viewer 最小權限，streamer/bot 為升級
  // 授權。跨站導航一律降 viewer，避免外部連結誘導使用者授權高權限。
  const requestedMode = parseTwitchLoginMode(request.nextUrl.searchParams.get("mode"));
  const mode = shouldClearAuthCookiesOnLogin(request) ? requestedMode : "viewer";
  const state = crypto.randomBytes(16).toString("hex");
  const origin = request.nextUrl.origin;
  const redirectUri = `${origin}/auth/twitch/callback`;

  const authUrl = new URL("https://id.twitch.tv/oauth2/authorize");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", twitchScopesForMode(mode).join(" "));
  authUrl.searchParams.set("state", state);

  const response = NextResponse.redirect(authUrl.toString());
  response.cookies.set("twitch_auth_state", state, getCookieOptions());
  // callback 依 mode 決定成功後落點（streamer/bot 回實況主頁）。
  response.cookies.set("twitch_auth_mode", mode, getCookieOptions());
  // 一般登入清舊 auth/refresh cookie，取消登入維持登出；升級授權
  // （streamer/bot）與已登入觀眾的重新授權（reauth=1）不清，取消授權時
  // 原 session 還在。
  // 跨站頂層導航也能觸發此 GET，無條件清等於登出 CSRF；
  // 只在自本站/手動輸入（Sec-Fetch-Site same-origin/none）時清。
  const isReauth = request.nextUrl.searchParams.get("reauth") === "1";
  if (mode === "viewer" && !isReauth && shouldClearAuthCookiesOnLogin(request)) {
    for (const name of ["auth_token", "refresh_token"]) {
      response.cookies.set(name, "", { ...getCookieOptions(), maxAge: 0 });
    }
  }
  response.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  return response;
}
