import { createHmac } from "crypto";
import { isIP } from "net";
import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";

// 第 6 輪審查 DB：交換 token 的上游 fetch 加逾時，後端卡住時不要讓登入頁無限等待
// 第 6 輪審查 DC：原本 10 秒短於後端正常的慢路徑，慢登入會被提早 abort 而後端照跑完。
// 第 6 輪審查 YQ 更正算式：後端慢路徑約 token 交換 20 秒（逾時不重試，僅
// DNS/連線拒絕等 pre-send 錯誤重試）+ userinfo 20 秒 x 最多 3 次加退避約 61 秒，
// 合計約 81 秒再加 DB 寫入（登入交易最壞再加約 21 秒），可超過預設 75 秒。
// 不調高預設：可救回的窗口極窄，且調高前須先確認 Vercel 函式上限與 VPS
// 反向代理逾時（皆未確認，見 PROJECT-STATUS.md 待使用者事項）。
// 可用 server-only env AUTH_EXCHANGE_TIMEOUT_MS 調整（無效值退回預設）。
const DEFAULT_EXCHANGE_TIMEOUT_MS = 75_000;

function resolveExchangeTimeoutMs(): number {
  const configured = Number(process.env.AUTH_EXCHANGE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_EXCHANGE_TIMEOUT_MS;
}

// 第 6 輪審查 EA：error / error_description 是未驗證的 query，原樣寫 log 可注入 CR/LF
// 偽造 log 行，原樣拼進 redirect 也可夾帶額外 query（與後端 DW O1 同一做法）。
// error 只接受 OAuth 標準錯誤碼白名單，其餘一律歸為 unknown_error。
const OAUTH_CALLBACK_ERROR_CODES = new Set([
  "access_denied",
  "invalid_request",
  "invalid_scope",
  "redirect_mismatch",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_response_type",
]);
const OAUTH_ERROR_DESCRIPTION_MAX_LENGTH = 200;
// C0/C1 控制字元與 Unicode 行分隔符，log 中會被當成換行
const OAUTH_LOG_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function normalizeOAuthCallbackError(value: string): string {
  return OAUTH_CALLBACK_ERROR_CODES.has(value) ? value : "unknown_error";
}

function sanitizeOAuthErrorDescription(value: string | null): string {
  if (!value) {
    return "";
  }
  return value.replace(OAUTH_LOG_CONTROL_CHARS, " ").slice(0, OAUTH_ERROR_DESCRIPTION_MAX_LENGTH);
}

/**
 * 第 6 輪審查 VH：後端 exchange 限流原本以 Vercel 共用 egress IP 計數，
 * 匿名者自填 state 反覆打 callback 可耗盡共用額度擋正常登入。設定
 * server-only 共用密鑰 EXCHANGE_CLIENT_IP_SECRET（與後端相同）時，
 * 把客戶端 IP 連同 HMAC 簽章傳給後端，後端驗簽後以客戶端 IP 計數。
 * 未設定密鑰或取不到合法 IP 時不帶 header，後端退回 egress IP 計數。
 */
function exchangeClientIpHeaders(request: NextRequest): Record<string, string> {
  const secret = process.env.EXCHANGE_CLIENT_IP_SECRET;
  if (!secret) return {};
  const forwardedFor = request.headers.get("x-forwarded-for");
  const clientIp = (
    forwardedFor?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    ""
  ).trim();
  if (!isIP(clientIp)) return {};
  const signature = createHmac("sha256", secret).update(clientIp).digest("hex");
  return {
    "x-exchange-client-ip": clientIp,
    "x-exchange-client-ip-signature": signature,
  };
}

function withNoStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  return response;
}

// 第 6 輪審查 ABG：交換失敗分流抽出，GET complexity 21 降回基準內，行為逐字不變
async function exchangeFailureRedirect(
  request: NextRequest,
  exchangeResponse: Response
): Promise<NextResponse> {
  // 第 6 輪審查 CN：後端以 400 INVALID_GRANT 表示 code 無效/過期/已使用，
  // 導回首頁提示重新登入，不當成伺服器錯誤。
  // 第 6 輪審查 ZH：409 ACCOUNT_STATE_CHANGED 為登入途中帳號狀態改變
  // （登入與刪帳競態），專屬提示重新登入，不落通用 exchange_failed
  // 「登入逾時或失敗」。兩分支都明寫 status，status 與 code 雙重吻合
  // 才分流（409 帶 INVALID_GRANT、400 帶 ACCOUNT_STATE_CHANGED 皆不分流）。
  if (exchangeResponse.status === 400 || exchangeResponse.status === 409) {
    const body = (await exchangeResponse.json().catch(() => null)) as {
      code?: unknown;
    } | null;
    if (exchangeResponse.status === 400 && body?.code === "INVALID_GRANT") {
      console.warn("[Auth Callback] Authorization code invalid or expired");
      return withNoStore(NextResponse.redirect(new URL("/?authError=invalid_grant", request.url)));
    }
    if (exchangeResponse.status === 409 && body?.code === "ACCOUNT_STATE_CHANGED") {
      console.warn("[Auth Callback] Account state changed during login");
      return withNoStore(
        NextResponse.redirect(new URL("/?authError=account_state_changed", request.url))
      );
    }
  }
  console.error("[Auth Callback] Token exchange failed", exchangeResponse.status);
  return withNoStore(NextResponse.redirect(new URL("/?authError=exchange_failed", request.url)));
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
    // 第 6 輪審查 EA：error 走白名單、description 去控制字元並截短，redirect 用 searchParams 編碼
    const reason = normalizeOAuthCallbackError(error);
    const description = sanitizeOAuthErrorDescription(errorDescription);
    console.error(`[Auth Callback] Twitch Error: ${reason} - ${description}`);
    const errorRedirect = new URL("/", request.url);
    errorRedirect.searchParams.set("authError", reason);
    return withNoStore(NextResponse.redirect(errorRedirect));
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
      return withNoStore(NextResponse.redirect(new URL("/?authError=server_config", request.url)));
    }

    // 必須傳遞 redirect_uri，因為 Twitch 要求交換 token 時的 redirect_uri
    // 必須與授權請求時完全相同
    const origin = request.nextUrl.origin;
    const redirectUri = `${origin}/auth/twitch/callback`;

    const exchangeResponse = await fetch(`${backendDataUrl}/auth/twitch/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...exchangeClientIpHeaders(request),
      },
      body: JSON.stringify({ code, redirectUri }),
      signal: AbortSignal.timeout(resolveExchangeTimeoutMs()),
    });

    if (!exchangeResponse.ok) {
      // 第 6 輪審查 ABG：await 不可省，helper 內 throw（如 redirect 建構失敗）
      // 須落入下方 catch 的 server_error，不 await 會繞過 catch 直接拋出 handler
      return await exchangeFailureRedirect(request, exchangeResponse);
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
