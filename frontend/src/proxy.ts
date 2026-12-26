import createMiddleware from "next-intl/middleware";
import { NextResponse, type NextRequest } from "next/server";
import { buildReportOnlyCsp } from "../csp.js";
import { resolvePublicBackendUrl } from "./lib/backend-url";
import { locales, defaultLocale } from "./i18n";

const intlMiddleware = createMiddleware({
  // 支援的語言列表
  locales,
  // 預設語言
  defaultLocale,
  // 使用前綴策略：始終在 URL 中顯示語言前綴
  localePrefix: "as-needed",
});

// 第 6 輪審查 WR（SEC-1）：CSP nonce + strict-dynamic 以 Report-Only 先行。
// 每請求產生 nonce，政策經 Content-Security-Policy-Report-Only 送出
// （不擋、只報告），既有強制 CSP（next.config 靜態版）不變。切換為強制
// 的條件與步驟見 frontend/csp.js 檔頭註解。
export default function proxy(request: NextRequest) {
  // 16 bytes 隨機值 base64（128 bits，符合 CSP 規格建議）
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const reportOnlyCsp = buildReportOnlyCsp({
    nonce,
    isDev: process.env.NODE_ENV !== "production",
    backendUrl: resolvePublicBackendUrl(),
    gaId: process.env.NEXT_PUBLIC_GA_ID,
  });

  // Next 從 request 的 content-security-policy 優先讀 nonce、fallback
  // report-only；清掉外來同名 header，避免 Next 讀不到 nonce 或被外部
  // 注入假 nonce。next-intl middleware 會複製 request headers 往下傳，
  // 故在呼叫前 set 即可；layout 另讀 x-nonce 傳給 next-themes/GA。
  request.headers.delete("content-security-policy");
  request.headers.set("x-nonce", nonce);
  request.headers.set("content-security-policy-report-only", reportOnlyCsp);

  // /auth/error 是 matcher 排除 auth 後唯一納入的真實 HTML 頁（登入失敗
  // 後端導向此頁）：繞過 next-intl，否則會被改寫成 /zh-TW/auth/error 變 404。
  const response =
    request.nextUrl.pathname === "/auth/error"
      ? NextResponse.next({ request: { headers: request.headers } })
      : intlMiddleware(request);

  // 重導向回應瀏覽器不套用 CSP，一律設定最簡單也無害。
  response.headers.set("Content-Security-Policy-Report-Only", reportOnlyCsp);
  return response;
}

export const config = {
  // 匹配所有路由，排除 API 路由、靜態檔案、認證路徑等
  matcher: [
    // 匹配所有頁面路由，排除 api, auth, _next, _vercel 和靜態資源
    "/((?!api|auth|_next|_vercel|.*\\..*).*)",
    // 也匹配根路由
    "/",
    // WR：登入失敗頁需 nonce/Report-Only（proxy 內繞過 next-intl）
    "/auth/error",
  ],
};
