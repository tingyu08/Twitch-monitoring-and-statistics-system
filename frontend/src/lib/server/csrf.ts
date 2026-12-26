import type { NextRequest } from "next/server";

/**
 * BFF route handler 的 CSRF 判斷（第 6 輪審查 AEL / rescore-2 #36）。
 *
 * auth cookie 是 SameSite=Lax：跨站 POST 不帶 cookie，但 logout route
 * 把後端 401 當已撤銷並在回應清 cookie，頂層導航的 Set-Cookie 瀏覽器
 * 會接受——所以「無 cookie」不能當放行理由，狀態改變的 BFF 端點一律
 * 先查 Origin，與後端 csrf.middleware 同一判斷順序。
 */

/** Origin 是否指向本站：等於 nextUrl.origin，或 host 與 Host header 相同。 */
function isOwnOrigin(origin: string, request: NextRequest): boolean {
  if (origin === request.nextUrl.origin) return true;
  try {
    // nextUrl 會正規化 127.0.0.1 → localhost（開發環境），只比 origin
    // 有誤擋風險；host 比對涵蓋這類同機不同寫法。誤擋代價高：
    // refresh 403 被當未登入、logout 403 讓 logout_pending 永遠清不掉。
    const host = request.headers.get("host");
    return host !== null && new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * 跨站狀態改變請求判斷：Origin 存在且非本站 → true（含字串 "null"）；
 * Origin 不存在才看 Sec-Fetch-Site，cross-site → true；其餘 false
 * （瀏覽器 POST 必送 Origin，缺 Origin 的是非瀏覽器客戶端）。
 */
export function isCrossSiteRequest(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (origin) return !isOwnOrigin(origin, request);
  return request.headers.get("sec-fetch-site") === "cross-site";
}

/**
 * GET /api/auth/login 是否清舊 auth cookie（RU：取消登入維持登出）。
 * 跨站頂層導航（外部連結、window.open、meta refresh）也能觸發 GET，
 * 無條件清 cookie 等於登出 CSRF；只在使用者自本站或手動輸入/書籤
 * （Sec-Fetch-Site same-origin / none）時清。same-site（子網域）沒有
 * 合法流程，不放行。無 Sec-Fetch-Site 的舊瀏覽器 fallback 看 Referer
 * 是否本站，兩者皆無不清（取消登入後可能仍登入，callback 會覆寫
 * cookie，屬可接受退化）。
 */
export function shouldClearAuthCookiesOnLogin(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite) return fetchSite === "same-origin" || fetchSite === "none";
  const referer = request.headers.get("referer");
  if (!referer) return false;
  try {
    return isOwnOrigin(new URL(referer).origin, request);
  } catch {
    return false;
  }
}
