import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

// 第 6 輪審查 DB：交換 token 的上游 fetch 加逾時，後端卡住時不要讓登入頁無限等待
// 第 6 輪審查 DC：原本 10 秒短於後端正常的慢路徑（Twitch token 端點 20 秒 x 最多 3 次
// 重試約 61 秒，加 userinfo 與 DB 寫入），慢登入會被提早 abort 而後端照跑完。
// 預設改 75 秒，可用 server-only env AUTH_EXCHANGE_TIMEOUT_MS 調整（無效值退回預設）。
const DEFAULT_EXCHANGE_TIMEOUT_MS = 75_000;

function resolveExchangeTimeoutMs(): number {
  const configured = Number(process.env.AUTH_EXCHANGE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_EXCHANGE_TIMEOUT_MS;
}

function withNoStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  return response;
}

/**
 * Twitch OAuth Callback Handler
 * 處理 Twitch 回傳的 authorization code，轉發給後端交換 Token
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get("code");
  const error = searchParams.get("error");
  const state = searchParams.get("state"); // 必須傳遞 state 用於 CSRF 驗證
  const errorDescription = searchParams.get("error_description");

  // 1. 處理 Twitch 回傳的錯誤
  if (error) {
    console.error(`[Auth Callback] Twitch Error: ${error} - ${errorDescription}`);
    return withNoStore(NextResponse.redirect(new URL(`/?authError=${error}`, request.url)));
  }

  // 2. 如果沒有 code，視為異常請求
  if (!code) {
    console.error("[Auth Callback] No authorization code received");
    return withNoStore(NextResponse.redirect(new URL("/?authError=no_code", request.url)));
  }

  const storedState = request.cookies.get("twitch_auth_state")?.value;
  if (!state || !storedState || state !== storedState) {
    console.error("[Auth Callback] CSRF State Mismatch");
    return withNoStore(NextResponse.redirect(new URL("/?authError=state_mismatch", request.url)));
  }

  try {
    const backendDataUrl = resolveBackendOrigin();
    if (!backendDataUrl) {
      console.error("[Auth Callback] Backend URL is not configured");
      return withNoStore(
        NextResponse.redirect(new URL("/?authError=server_config", request.url))
      );
    }

    // 必須傳遞 redirect_uri，因為 Twitch 要求交換 token 時的 redirect_uri
    // 必須與授權請求時完全相同
    const origin = request.nextUrl.origin;
    const redirectUri = `${origin}/auth/twitch/callback`;

    const exchangeResponse = await fetch(`${backendDataUrl}/auth/twitch/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code, redirectUri }),
      signal: AbortSignal.timeout(resolveExchangeTimeoutMs()),
    });

    if (!exchangeResponse.ok) {
      // 第 6 輪審查 CN：後端以 400 INVALID_GRANT 表示 code 無效/過期/已使用，
      // 導回首頁提示重新登入，不當成伺服器錯誤。
      if (exchangeResponse.status === 400) {
        const body = (await exchangeResponse.json().catch(() => null)) as {
          code?: unknown;
        } | null;
        if (body?.code === "INVALID_GRANT") {
          console.warn("[Auth Callback] Authorization code invalid or expired");
          return withNoStore(
            NextResponse.redirect(new URL("/?authError=invalid_grant", request.url))
          );
        }
      }
      console.error("[Auth Callback] Token exchange failed", exchangeResponse.status);
      return withNoStore(NextResponse.redirect(new URL("/?authError=exchange_failed", request.url)));
    }

    const { accessToken, refreshToken } = (await exchangeResponse.json()) as {
      accessToken: string;
      refreshToken: string;
    };

    const isProd = process.env.NODE_ENV === "production";
    const response = NextResponse.redirect(new URL("/dashboard/viewer", request.url));

    // 使用 "lax" 而非 "none" 以避免 third-party cookie 阻擋問題
    // 因為前端和 API routes 在同一個域名下，不需要 cross-site cookie
    response.cookies.set("auth_token", accessToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60,
    });

    response.cookies.set("refresh_token", refreshToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 24 * 60 * 60,
    });

    response.cookies.delete("twitch_auth_state");
    return withNoStore(response);
  } catch (err) {
    // 第 6 輪審查 DB：交換逾時視為交換失敗，導回首頁顯示對應提示
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      console.error("[Auth Callback] Token exchange timed out");
      return withNoStore(
        NextResponse.redirect(new URL("/?authError=exchange_failed", request.url))
      );
    }
    console.error("[Auth Callback] Error building redirect URL:", err);
    return withNoStore(NextResponse.redirect(new URL("/?authError=server_error", request.url)));
  }
}
