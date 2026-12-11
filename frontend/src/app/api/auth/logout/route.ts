import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

export const dynamic = "force-dynamic";

const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

export async function POST(request: NextRequest) {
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
        console.error(
          `[Auth Logout] Backend logout failed with status ${backendResponse.status}`
        );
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

  const response = NextResponse.json(
    backendRevoked
      ? { message: "Logged out successfully" }
      : { message: "Backend logout failed; will retry" },
    {
      status: backendRevoked ? 200 : 502,
      headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
    }
  );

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
