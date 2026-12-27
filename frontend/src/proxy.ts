import createMiddleware from "next-intl/middleware";
import { NextResponse, type NextRequest } from "next/server";
import { buildNonceCsp } from "../csp.js";
import { resolvePublicBackendUrl } from "./lib/backend-url";
import { locales, defaultLocale } from "./i18n";

const intlMiddleware = createMiddleware({
  // 支援的語言列表
  locales,
  // 預設語言
  defaultLocale,
  // 使用前綴策略：預設語言不帶前綴，其餘語言帶前綴
  localePrefix: "as-needed",
});

// CSP nonce + strict-dynamic 強制執行（定案見 frontend/csp.js 檔頭）。
// 每請求產生 nonce，政策經強制 Content-Security-Policy 送出並保留
// report-uri 收集違規；next.config 靜態版只作 proxy 覆蓋不到路徑的
// 底線。代價是全站 HTML 動態渲染、無法靜態快取，安全優先已定案。
export default function proxy(request: NextRequest) {
  // 16 bytes 隨機值 base64（128 bits，符合 CSP 規格建議）
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const nonceCsp = buildNonceCsp({
    nonce,
    isDev: process.env.NODE_ENV !== "production",
    backendUrl: resolvePublicBackendUrl(),
    gaId: process.env.NEXT_PUBLIC_GA_ID,
  });

  // Next 從 request 的 content-security-policy 讀 nonce 套到 inline
  // script；覆寫外來同名 header 防注入假 nonce，並清掉外來
  // report-only（不再送 Report-Only，外來值只會混淆判讀）。
  // next-intl middleware 會複製 request headers 往下傳，故在呼叫前
  // set 即可；layout 另讀 x-nonce 傳給 next-themes/GA。
  request.headers.delete("content-security-policy-report-only");
  request.headers.set("x-nonce", nonce);
  request.headers.set("content-security-policy", nonceCsp);

  // /auth/error 是 matcher 排除 auth 後唯一納入的真實 HTML 頁（登入失敗
  // 後端導向此頁）：繞過 next-intl，否則會被改寫成 /zh-TW/auth/error 變 404。
  const response =
    request.nextUrl.pathname === "/auth/error"
      ? NextResponse.next({ request: { headers: request.headers } })
      : intlMiddleware(request);

  // 覆蓋 next.config 靜態底線版；重導向回應瀏覽器不套用 CSP，
  // 一律設定最簡單也無害。
  response.headers.set("Content-Security-Policy", nonceCsp);
  response.headers.delete("Content-Security-Policy-Report-Only");
  return response;
}

export const config = {
  // 匹配所有頁面路由，排除 API、認證、_next、_vercel 與已知靜態資產
  // 副檔名。含點的未知路徑（如 /foo.bar）是 Next 回的 404 HTML，
  // 必須納入才有 nonce，否則強制 CSP 下 inline script 被擋；
  // api/auth 以路徑邊界排除，/authors 等一般頁面不誤傷。
  matcher: [
    "/((?!(?:api|auth)(?:/|$)|_next/|_vercel/|.*\\.(?:ico|png|jpg|jpeg|gif|svg|webp|avif|css|js|mjs|map|txt|xml|json|woff|woff2|ttf|otf)$).*)",
    // 也匹配根路由
    "/",
    // 登入失敗頁需 nonce（proxy 內繞過 next-intl）
    "/auth/error",
  ],
};
