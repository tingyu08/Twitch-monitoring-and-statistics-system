import { NextRequest, NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

// 強制動態渲染
export const dynamic = "force-dynamic";

const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

export async function POST(request: NextRequest) {
  // 嘗試調用後端登出 API（設置 5 秒超時）
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    // 獲取 Cookie
    const authToken = request.cookies.get("auth_token")?.value;
    const refreshToken = request.cookies.get("refresh_token")?.value;

    // 構建 Cookie 字串
    const cookieParts: string[] = [];
    if (authToken) cookieParts.push(`auth_token=${authToken}`);
    if (refreshToken) cookieParts.push(`refresh_token=${refreshToken}`);
    const cookieString = cookieParts.join("; ");

    // 調用後端登出 API
    const backendOrigin = resolveBackendOrigin();
    if (!backendOrigin) {
      console.error("[Auth Logout] Backend URL is not configured");
    } else {
      const backendResponse = await fetch(`${backendOrigin}/api/auth/logout`, {
        method: "POST",
        headers: {
        Cookie: cookieString,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });
      if (!backendResponse.ok) {
        // 後端沒成功登出時 tokenVersion 不會遞增、extension token 仍有效；
        // 至少留下 log，不要靜默失敗（仍清前端 cookie）。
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

  // 無論後端調用成功與否，都清除前端的 Cookie
  const response = NextResponse.json(
    { message: "Logged out successfully" },
    {
      status: 200,
      headers: {
        "Cache-Control": NO_STORE_CACHE_CONTROL,
      },
    }
  );

  // 清除 auth_token（使用 "lax" 以匹配設定時的 sameSite）
  response.cookies.set("auth_token", "", {
    expires: new Date(0),
    path: "/",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
  });

  // 清除 refresh_token（使用 "lax" 以匹配設定時的 sameSite）
  response.cookies.set("refresh_token", "", {
    expires: new Date(0),
    path: "/",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
  });

  return response;
}
