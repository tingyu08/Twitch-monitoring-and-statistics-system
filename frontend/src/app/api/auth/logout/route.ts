import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";
import { errorResponse } from "@/lib/server/error-response";
import { isCrossSiteRequest } from "@/lib/server/csrf";

export const dynamic = "force-dynamic";

// 第 6 輪審查 DA：縱深防禦。私人統計端點已改 no-store，但部署前已被瀏覽器以
// private max-age 存下的回應（或未來誤設快取的端點）仍可能讓同機下一位使用者讀到；
// 登出時請瀏覽器清掉本站 HTTP 快取。只用 "cache"：不清 cookies/storage（cookie
// 由下方明確過期；localStorage 有非敏感的 UI 偏好）。相容性：Chromium 61+、
// Firefox 63+ 支援，Safari 17+ 部分支援；不支援的瀏覽器直接忽略此 header，
// 且只在安全來源（HTTPS / localhost）生效，不影響登出本身。
// 第 6 輪審查 DD：只在 backendRevoked（200/401）時送。502 時 logout_pending 會讓
// 後續每次載入頁面都重試登出，若 502 也送，backend 故障期間每次載入都會清空整站
// 快取；這段期間 auth_token 已清掉，等後端恢復、重試成功時再清一次即可。
const CLEAR_SITE_DATA = '"cache"';

export async function POST(request: NextRequest) {
  // AEL #36：跨站 POST 不帶 Lax cookie，但下方把後端 401 當已撤銷並
  // 清 cookie，頂層導航回應的 Set-Cookie 會被接受——無 cookie 也要擋。
  // 403 不設任何 cookie、不送 Clear-Site-Data。
  if (isCrossSiteRequest(request)) {
    return errorResponse(403, "CSRF_ORIGIN_REJECTED", "Cross-origin request rejected");
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4000);
  let backendRevoked = false;

  try {
    const authToken = request.cookies.get("auth_token")?.value;
    const refreshToken = request.cookies.get("refresh_token")?.value;
    const cookieParts: string[] = [];
    if (authToken) cookieParts.push(`auth_token=${authToken}`);
    if (refreshToken) cookieParts.push(`refresh_token=${refreshToken}`);

    const backendOrigin = resolveBackendOrigin();
    if (!backendOrigin) {
      console.error("[Auth Logout] Backend URL is not configured");
    } else {
      const backendResponse = await fetch(`${backendOrigin}/api/auth/logout`, {
        method: "POST",
        headers: {
          Cookie: cookieParts.join("; "),
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });
      // 第 6 輪審查 AY：後端 logout tx 全有全無。200 是本次撤銷成功；
      // 401 是 tokenVersion 已不符/憑證已失效，代表先前已撤銷。兩者都可
      // 清掉兩個 cookie 並解除 logout_pending。5xx/逾時則回 502 且保留
      // refresh cookie，讓下次 getMe 的 logout_pending 重試還能成功。
      backendRevoked = backendResponse.ok || backendResponse.status === 401;
      if (!backendRevoked) {
        console.error(`[Auth Logout] Backend logout failed with status ${backendResponse.status}`);
      }
    }
  } catch (error) {
    console.error(
      "[Auth Logout] Backend logout request failed:",
      error instanceof Error ? error.message : error
    );
  } finally {
    clearTimeout(timeoutId);
  }

  // XI（ERR-3）：502 失敗統一 { error, code }（XW 改走 errorResponse），
  // 前端只看 status、不讀 message；成功維持 { message }。
  const response = backendRevoked
    ? NextResponse.json(
        { message: "Logged out successfully" },
        {
          status: 200,
          headers: { "Cache-Control": NO_STORE_CACHE_CONTROL, "Clear-Site-Data": CLEAR_SITE_DATA },
        }
      )
    : errorResponse(502, "BAD_GATEWAY", "Backend logout failed; will retry");

  response.cookies.set("auth_token", "", {
    expires: new Date(0),
    path: "/",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
  });

  if (backendRevoked) {
    response.cookies.set("refresh_token", "", {
      expires: new Date(0),
      path: "/",
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
    });
  }

  return response;
}
