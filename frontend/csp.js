// CSP 定案：nonce + strict-dynamic 強制執行，靜態 HTML 快取讓位。
// proxy.ts 每請求產生 nonce，buildNonceCsp 產生 script-src
// 'self' 'nonce-…' 'strict-dynamic' 的政策，經強制
// Content-Security-Policy 送出並保留 report-uri /api/csp-report
// 收集違規（後端 backend/src/routes/csp-report.routes.ts，專屬限流
// + 簽名彙總節流 + logger CSP_REPORT 分類）。Next 從 request 的
// content-security-policy header 讀 nonce 套到自己的 inline script，
// next-themes/GA 則由 layout 讀 x-nonce 以 nonce prop 接上。
// next.config 靜態版保留作 proxy 覆蓋不到路徑的底線（靜態資產、
// global-error 預產頁、平台標頭優先序未驗證時的最壞情況），故靜態版
// 仍含 'unsafe-inline'：拿掉它在 proxy 標頭未勝出時會擋掉全站 inline
// script 使頁面失去互動，安全收益卻只剩底線路徑；proxy 覆蓋的頁面
// 一律以 nonce 版為準、無 inline 允許。兩份同名標頭在自架 next start
// 由 proxy 後寫勝出，Vercel 上線前須以 preview curl 確認只有一份
// nonce 版（見 docs/technical/pending-decisions.md）。
// style-src 維持 'unsafe-inline' 不上 nonce：sonner 載入時自行插入
// <style> 且不支援 nonce、DateRangePicker 有 inline <style>、SSR
// style="" 屬性 nonce 也蓋不住；script 才是 XSS 主向量。
// 全站靜態快取與 per-request nonce 根本衝突（靜態頁 inline script
// 無 nonce，strict-dynamic 下連 'self' 都被忽略）：定案接受 HTML
// 動態渲染、/_next/static 資產維持 immutable 快取；重評條件為 Next
// 免 nonce 嚴格 CSP 機制（experimental.externalBrowserRuntime）穩定。
// 外部來源盤點：GA（有 NEXT_PUBLIC_GA_ID 才載入）、Socket.IO 直連後端
// origin（NEXT_PUBLIC_BACKEND_URL，https+wss）；圖片走 next/image
// 同源代理、字型 next/font 自託管、無 iframe/worker，故不放行
// Twitch CDN 等網域。
function originOf(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// nonce 進 header 前驗格式（base64 字元集 + 最短長度 22，約 128 bits），
// 防誤傳固定短字串或 header injection；proxy 產生的是 16 bytes base64（24 字元）。
const NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{22,}$/;

function buildDirectives({ isDev = false, backendUrl = null, gaId = null, nonce = null } = {}) {
  const backendOrigin = originOf(backendUrl);
  // nonce 版 script-src 用 strict-dynamic，host allowlist
  // 與 'self' 在支援的瀏覽器會被忽略（'self' 保留作語意標示）；GA script
  // 帶 nonce 載入、子資源由 strict-dynamic 信任，故不放 googletagmanager host。
  // 不加 'unsafe-inline' fallback：Next 16 支援的瀏覽器都認得 nonce。
  const scriptSrc = nonce
    ? ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]
    : ["'self'", "'unsafe-inline'"];
  const imgSrc = ["'self'", "data:"];
  const connectSrc = ["'self'"];
  if (gaId) {
    if (!nonce) {
      scriptSrc.push("https://www.googletagmanager.com");
    }
    imgSrc.push("https://*.google-analytics.com", "https://*.googletagmanager.com");
    connectSrc.push(
      "https://*.google-analytics.com",
      "https://*.analytics.google.com",
      "https://*.googletagmanager.com"
    );
  }
  if (backendOrigin) {
    connectSrc.push(backendOrigin);
    // Socket.IO websocket 需 wss（dev http 對應 ws）
    connectSrc.push(backendOrigin.replace(/^https:/, "wss:").replace(/^http:/, "ws:"));
  }
  if (isDev) {
    // Next dev HMR 需要 unsafe-eval；後端預設 localhost:4000（useWebSocket fallback）
    scriptSrc.push("'unsafe-eval'");
    connectSrc.push(
      "http://localhost:4000",
      "http://127.0.0.1:4000",
      "ws://localhost:4000",
      "ws://127.0.0.1:4000"
    );
  }
  return [
    ["default-src", ["'self'"]],
    // 注意順序：Next 以 startsWith('script-src') 前綴比對找 nonce 所在指令，
    // script-src 必須排在 script-src-attr 之前（測試鎖住）。
    ["script-src", scriptSrc],
    // inline event handler 全擋（React 用 addEventListener，
    // Next/next-themes/sonner/GA 用 <script>/<style> 元素，不受影響）
    ["script-src-attr", ["'none'"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", imgSrc],
    // 全站無 <video>/<audio>，media 全擋
    ["media-src", ["'none'"]],
    ["font-src", ["'self'"]],
    ["connect-src", [...new Set(connectSrc)]],
    ["worker-src", ["'none'"]],
    ["frame-src", ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
  ];
}

function serialize(directives) {
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

function buildCsp(options = {}) {
  return serialize(buildDirectives(options));
}

// nonce 強制版，與靜態底線版共用指令產生、僅 script-src 不同。
function buildNonceCsp({ nonce, ...options } = {}) {
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    throw new Error("buildNonceCsp: nonce 格式不合法（需 base64 字元集、至少 22 字元）");
  }
  // report-uri 只加在 nonce 版：強制後仍收集違規供觀察，靜態底線版
  // 違規量大且無診斷價值。
  // 同源相對路徑，經 next.config rewrites 轉後端 /api/csp-report；
  // 後端 origin 未設定（rewrites 為空）時報告會 404，不影響頁面。
  return `${serialize(buildDirectives({ ...options, nonce }))}; report-uri /api/csp-report`;
}

// 全站安全標頭集中在此純函式，next.config 與
// 測試共用同一份，避免標頭寫在 config 裡測不到。Permissions-Policy 只
// 關本站用不到的功能（相機/麥克風/定位/付款/USB 全站無使用點）；
// clipboard、fullscreen 等預設 self 的功能不動，避免擋正常操作。
// nonce 版標頭不在此清單：nonce 每請求不同，由 proxy.ts 產生送出並覆蓋此底線。
function buildSecurityHeaders(options = {}) {
  return [
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Content-Security-Policy", value: buildCsp(options) },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    },
  ];
}

module.exports = { buildCsp, buildNonceCsp, buildSecurityHeaders };
