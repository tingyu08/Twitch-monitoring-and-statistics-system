import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

// 強制動態渲染
export const dynamic = "force-dynamic";

const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

/**
 * Session refresh 轉送（第 4 輪審查 AD）。
 * 比照 logout route handler：不依賴 Vercel rewrite 轉送 Set-Cookie，
 * 由前端網域的 route handler 把後端簽的新 auth_token/refresh_token
 * cookie 原樣寫回。後端 cookie 沒有 Domain 屬性，寫回時 host 就是前端網域。
 */
export async function POST(request: NextRequest) {
  const refreshToken = request.cookies.get("refresh_token")?.value;
  if (!refreshToken) {
    return NextResponse.json(
      { error: "Missing refresh token", code: "AUTH_REFRESH_TOKEN_MISSING" },
      { status: 401, headers: { "Cache-Control": NO_STORE_CACHE_CONTROL } }
    );
  }

  const backendOrigin = resolveBackendOrigin();
  if (!backendOrigin) {
    console.error("[Auth Refresh] Backend URL is not configured");
    return NextResponse.json(
      { error: "Backend URL is not configured", code: "BAD_GATEWAY" },
      { status: 502, headers: { "Cache-Control": NO_STORE_CACHE_CONTROL } }
    );
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const backendResponse = await fetch(`${backendOrigin}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: `refresh_token=${refreshToken}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });

    const body = await backendResponse.text();
    const response = new NextResponse(body, {
      status: backendResponse.status,
      headers: {
        "Content-Type": backendResponse.headers.get("content-type") || "application/json",
        "Cache-Control": NO_STORE_CACHE_CONTROL,
      },
    });

    const setCookies =
      typeof backendResponse.headers.getSetCookie === "function"
        ? backendResponse.headers.getSetCookie()
        : [backendResponse.headers.get("set-cookie")].filter((value): value is string =>
            Boolean(value)
          );
    const retryAfter = backendResponse.headers.get("retry-after");
    if (retryAfter) response.headers.set("Retry-After", retryAfter); // SU
    for (const cookie of setCookies) {
      response.headers.append("set-cookie", cookie);
    }

    return response;
  } catch (error) {
    // 第 6 輪審查 BX：上游失敗留 server log；只記 message，不記 cookie/body
    console.error("[Auth Refresh] Upstream request failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "Failed to refresh token", code: "BAD_GATEWAY" },
      { status: 502, headers: { "Cache-Control": NO_STORE_CACHE_CONTROL } }
    );
  } finally {
    clearTimeout(timeoutId);
  }
}
