import { createHmac } from "crypto";
import { isIP } from "net";
import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";

// 交換 token 的上游 fetch 加逾時，後端卡住時不要讓登入頁無限等待。
// 定案值：後端登入 OAuth 總預算 35 秒（auth.service
// LOGIN_OAUTH_DEADLINE_MS）+ 舊 token 存活探測上限 10 秒
// （LOGIN_TOKEN_PROBE_BUDGET_MS）+ token 交易最壞約 21 秒
// = 66 秒
// （一般情況；upsert 等鎖極端情況可再疊加），前端預設 75 秒
// 留餘裕。調高前須先確認 Vercel 函式上限與 VPS 反向代理逾時
// （建議代理 120 秒；設定清單見 docs/technical/pending-decisions.md），
// 否則平台先切斷、友善錯誤文案看不到。
// 可用 server-only env AUTH_EXCHANGE_TIMEOUT_MS 調整，須為 1000..300000 的整數
// （小數會讓 AbortSignal.timeout 同步丟 RangeError、
// 過大值超 timer 上限溢位、把秒當毫秒的極小值會讓交換必逾時；
// 非法值記 warn 退回預設，未設或純空白視同未設、不 warn）。
const DEFAULT_EXCHANGE_TIMEOUT_MS = 75_000;
const MIN_EXCHANGE_TIMEOUT_MS = 1_000;
const MAX_EXCHANGE_TIMEOUT_MS = 300_000;

function resolveExchangeTimeoutMs(): number {
  const raw = process.env.AUTH_EXCHANGE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_EXCHANGE_TIMEOUT_MS;
  }
  const configured = Number(raw);
  if (
    Number.isInteger(configured) &&
    configured >= MIN_EXCHANGE_TIMEOUT_MS &&
    configured <= MAX_EXCHANGE_TIMEOUT_MS
  ) {
    return configured;
  }
  // 比照後端 env-schema：警告不印原始值
  console.warn("[Auth Callback] Invalid AUTH_EXCHANGE_TIMEOUT_MS, using default 75000ms");
  return DEFAULT_EXCHANGE_TIMEOUT_MS;
}

// error / error_description 是未驗證的 query，原樣寫 log 可注入 CR/LF
// 偽造 log 行，原樣拼進 redirect 也可夾帶額外 query（與後端同一做法）。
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
 * 後端 exchange 限流原本以 Vercel 共用 egress IP 計數，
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

// 終局 redirect 統一帶 no-store；clearState 為真時一併清
// twitch_auth_state，避免同一 state 在 5 分鐘有效期內被重用。只在 callback
// 的 state 與 cookie 相符（該登入流程的終局）時清：mismatch 時清掉會連帶
// 弄死另一分頁進行中的登入（其 state 已覆寫 cookie），且無安全收益。
function finalizeRedirect(response: NextResponse, clearState: boolean): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  if (clearState) {
    response.cookies.delete("twitch_auth_state");
    response.cookies.delete("twitch_auth_mode");
  }
  return response;
}

// 後端回 200 但缺 token 時不可把 undefined 寫進 cookie
// 導向 dashboard；只記有無、不記 token 值。
function parseExchangeTokens(body: unknown): { accessToken: string; refreshToken: string } | null {
  const record =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  const accessToken = record?.accessToken;
  const refreshToken = record?.refreshToken;
  const hasAccessToken = typeof accessToken === "string" && accessToken !== "";
  const hasRefreshToken = typeof refreshToken === "string" && refreshToken !== "";
  if (!hasAccessToken || !hasRefreshToken) {
    console.error("[Auth Callback] Token exchange response missing tokens", {
      hasAccessToken,
      hasRefreshToken,
    });
    return null;
  }
  return { accessToken: accessToken as string, refreshToken: refreshToken as string };
}

// 交換失敗分流抽出，GET complexity 21 降回基準內，行為逐字不變
async function exchangeFailureRedirect(
  request: NextRequest,
  exchangeResponse: Response
): Promise<NextResponse> {
  // 後端以 400 INVALID_GRANT 表示 code 無效/過期/已使用，
  // 導回首頁提示重新登入，不當成伺服器錯誤。
  // 409 ACCOUNT_STATE_CHANGED 為登入途中帳號狀態改變
  // （登入與刪帳競態），專屬提示重新登入，不落通用 exchange_failed
  // 「登入逾時或失敗」。兩分支都明寫 status，status 與 code 雙重吻合
  // 才分流（409 帶 INVALID_GRANT、400 帶 ACCOUNT_STATE_CHANGED 皆不分流）。
  // 進到這裡 state 已驗證相符，終局 redirect 一律清 state cookie。
  if (exchangeResponse.status === 400 || exchangeResponse.status === 409) {
    const body = (await exchangeResponse.json().catch(() => null)) as {
      code?: unknown;
    } | null;
    if (exchangeResponse.status === 400 && body?.code === "INVALID_GRANT") {
      console.warn("[Auth Callback] Authorization code invalid or expired");
      return finalizeRedirect(
        NextResponse.redirect(new URL("/?authError=invalid_grant", request.url)),
        true
      );
    }
    if (exchangeResponse.status === 409 && body?.code === "ACCOUNT_STATE_CHANGED") {
      console.warn("[Auth Callback] Account state changed during login");
      return finalizeRedirect(
        NextResponse.redirect(new URL("/?authError=account_state_changed", request.url)),
        true
      );
    }
  }
  console.error("[Auth Callback] Token exchange failed", exchangeResponse.status);
  return finalizeRedirect(
    NextResponse.redirect(new URL("/?authError=exchange_failed", request.url)),
    true
  );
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
  const storedState = request.cookies.get("twitch_auth_state")?.value;
  // state 相符代表這是該登入流程的終局，redirect 時清 state cookie；
  // 不相符不清，避免弄死另一分頁進行中的登入。
  const stateMatches = Boolean(state) && state === storedState;

  // 1. 處理 Twitch 回傳的錯誤
  if (error) {
    // error 走白名單、description 去控制字元並截短，redirect 用 searchParams 編碼
    const reason = normalizeOAuthCallbackError(error);
    const description = sanitizeOAuthErrorDescription(errorDescription);
    console.error(`[Auth Callback] Twitch Error: ${reason} - ${description}`);
    const errorRedirect = new URL("/", request.url);
    errorRedirect.searchParams.set("authError", reason);
    return finalizeRedirect(NextResponse.redirect(errorRedirect), stateMatches);
  }

  // 2. 如果沒有 code，視為異常請求
  if (!code) {
    console.error("[Auth Callback] No authorization code received");
    return finalizeRedirect(
      NextResponse.redirect(new URL("/?authError=no_code", request.url)),
      stateMatches
    );
  }

  if (!state || !storedState || state !== storedState) {
    console.error("[Auth Callback] CSRF State Mismatch");
    return finalizeRedirect(
      NextResponse.redirect(new URL("/?authError=state_mismatch", request.url)),
      false
    );
  }

  // catch 的 log 標失敗階段，連不上後端（請求未送達）與讀 body 中斷
  // （後端可能已完成登入、code 已消耗）處置不同，不可都誤標建 redirect 失敗。
  let stage:
    | "resolve_backend_origin"
    | "exchange_request"
    | "exchange_failure_redirect"
    | "parse_exchange_response"
    | "build_success_redirect" = "resolve_backend_origin";
  try {
    const backendDataUrl = resolveBackendOrigin();
    if (!backendDataUrl) {
      console.error("[Auth Callback] Backend URL is not configured");
      return finalizeRedirect(
        NextResponse.redirect(new URL("/?authError=server_config", request.url)),
        true
      );
    }

    // 必須傳遞 redirect_uri，因為 Twitch 要求交換 token 時的 redirect_uri
    // 必須與授權請求時完全相同
    const origin = request.nextUrl.origin;
    const redirectUri = `${origin}/auth/twitch/callback`;

    stage = "exchange_request";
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
      stage = "exchange_failure_redirect";
      // await 不可省，helper 內 throw（如 redirect 建構失敗）
      // 須落入下方 catch 的 server_error，不 await 會繞過 catch 直接拋出 handler
      return await exchangeFailureRedirect(request, exchangeResponse);
    }

    stage = "parse_exchange_response";
    const tokens = parseExchangeTokens(await exchangeResponse.json());
    if (!tokens) {
      return finalizeRedirect(
        NextResponse.redirect(new URL("/?authError=server_error", request.url)),
        true
      );
    }

    stage = "build_success_redirect";
    const isProd = process.env.NODE_ENV === "production";
    // 升級授權（streamer/bot）成功回實況主頁，一般登入回觀眾頁；
    // mode cookie 由登入路由寫入，白名單外一律觀眾頁。
    const authMode = request.cookies.get("twitch_auth_mode")?.value;
    const landing =
      authMode === "streamer" || authMode === "bot" ? "/dashboard/streamer" : "/dashboard/viewer";
    const response = NextResponse.redirect(new URL(landing, request.url));

    // 使用 "lax" 而非 "none" 以避免 third-party cookie 阻擋問題
    // 因為前端和 API routes 在同一個域名下，不需要 cross-site cookie
    response.cookies.set("auth_token", tokens.accessToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60,
    });

    response.cookies.set("refresh_token", tokens.refreshToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 24 * 60 * 60,
    });

    return finalizeRedirect(response, true);
  } catch (err) {
    // 交換逾時視為交換失敗，導回首頁顯示對應提示
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      console.error("[Auth Callback] Token exchange timed out");
      return finalizeRedirect(
        NextResponse.redirect(new URL("/?authError=exchange_failed", request.url)),
        true
      );
    }
    console.error("[Auth Callback] Unexpected error during token exchange", { stage }, err);
    return finalizeRedirect(
      NextResponse.redirect(new URL("/?authError=server_error", request.url)),
      true
    );
  }
}
