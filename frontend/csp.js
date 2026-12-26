// 第 6 輪審查 UB（code review 缺點：CSP）：前端原本只有 frame-ancestors。
// 靜態 CSP（無 nonce）：Next/next-themes/GA init 與 sonner 需要 inline script/style，
// 故保留 'unsafe-inline'；主要效果是限制外部腳本、連線、iframe、object、base。
// 第 6 輪審查 WB（SEC-1）：先以 script-src-attr 'none' 擋 inline event handler
// 注入（<img onerror> 型）、media-src 'none' 收緊，當時未上 nonce。
// 第 6 輪審查 WR（SEC-1）：nonce + strict-dynamic 以 Report-Only 先行。
// proxy.ts 每請求產生 nonce，buildReportOnlyCsp 產生與強制版相同、僅
// script-src 換成 'self' 'nonce-…' 'strict-dynamic' 的政策，經
// Content-Security-Policy-Report-Only 送出（不擋、只報告）；既有強制 CSP
// （next.config headers() 靜態版）保留不變。Next 會從 request 的
// content-security-policy-report-only header 讀 nonce 套到自己的 inline
// script（Next 16 get-script-nonce-from-header，強制版 header 優先，
// 故 proxy 必須清掉外來 content-security-policy request header），
// next-themes/GA 則由 layout 讀 x-nonce 以 nonce prop 接上。
// style-src 維持 'unsafe-inline' 不上 nonce：sonner 載入時自行插入 <style>
// 且不支援 nonce、DateRangePicker 有 inline <style>、SSR style="" 屬性
// nonce 也蓋不住；在 style-src 加 nonce 反而會讓 'unsafe-inline' 被忽略
// 而破版。script 才是 XSS 主向量，本批只收 script。
// 殘餘風險：強制版 'unsafe-inline' 仍允許 <script> 注入（目前無注入點，
// 屬縱深防禦），Report-Only 階段不提供實際防護。
// AEY（rescore-2 #22）：Report-Only 加 report-uri /api/csp-report，
// 經前端 rewrite 進後端收集端點（backend/src/routes/csp-report.routes.ts，
// 專屬限流 + 簽名彙總節流 + logger CSP_REPORT 分類）。強制版不加
// report-uri：靜態版違規量大且無診斷價值。收集只是切換評估的依據，
// 切換與否仍待使用者拍板（下方三選一）。
// 切換為強制執行的條件（全部成立才切，由使用者/後續批次執行，不要直接強制）：
// 1. production build（部署實際用的打包器）啟動後，首頁、/en、dashboard、
//    /auth/error、404 頁的 HTML script nonce 與 Report-Only header 一致、
//    每請求不同（curl/檢視原始碼驗，DevTools Elements 會隱藏 nonce 值）。
// 2. 真瀏覽器走過首頁、dashboard、切換主題與語言、登入失敗頁，監聽
//    securitypolicyviolation（disposition === "report"）script 類違規為零；
//    先故意觸發一次違規確認監聽有效。console 訊息不可作判準（無
//    收集端點上線後改以 CSP_REPORT log 為準；先手動 POST 一筆假報告
//    確認端點活著，否則「零報告」可能只是收集壞掉）。
// 3. GA 開與關各 build 一次驗證（NEXT_PUBLIC_GA_ID 於 build 時寫死）；
//    GA 未定案只能以「關」狀態切換，日後開啟須重驗。
// 4. 切換方式：proxy 改送強制 Content-Security-Policy（nonce 版），
//    next.config 靜態版保留作 proxy 覆蓋不到路徑（如含點網址）的底線，
//    不可移除；report-uri 收集端點已備（AEY），切換後保留觀察。
// 分路由 nonce 不做：CSP 於文件載入時固定，軟導航進 dashboard 會沿用
// 首頁政策而不生效。
// ADW（rescore-2 #18）：nonce 與靜態 HTML 根本衝突——root layout 讀
// headers() 取 nonce 使全站動態；實測移除後 [locale] 幾乎全數可 SSG，
// 但靜態頁 inline script（next-themes/GA/RSC 資料）與外部 chunk 全無
// nonce，strict-dynamic 下連 'self' 都被忽略，上方切換條件 1、2 會
// 直接失敗，CI 的 security-headers e2e 也會紅。故靜態化等於放棄
// nonce 路線，與強制切換同屬使用者決策（#22 三選一：強制 nonce 維持
// 動態／放棄 nonce 改靜態／等下述機制穩定後兼得）。重評條件：
// Next experimental.externalBrowserRuntime（16.5.3 已內建，目標為免
// nonce 的嚴格 CSP + 靜態頁，但型別註解自承 RSC 資料與 Turbopack
// 啟動碼尚未完成、且強制 react@experimental）穩定後再評估。
// 外部來源盤點：GA（有 NEXT_PUBLIC_GA_ID 才載入）、Socket.IO 直連後端 origin
// （NEXT_PUBLIC_BACKEND_URL，https+wss）；圖片走 next/image 同源代理、字型 next/font
// 自託管、無 iframe/worker，故不放行 Twitch CDN 等網域。
function originOf(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// WR：nonce 進 header 前驗格式（base64 字元集 + 最短長度 22，約 128 bits），
// 防誤傳固定短字串或 header injection；proxy 產生的是 16 bytes base64（24 字元）。
const NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{22,}$/;

function buildDirectives({ isDev = false, backendUrl = null, gaId = null, nonce = null } = {}) {
  const backendOrigin = originOf(backendUrl);
  // WR：Report-Only（nonce）版 script-src 用 strict-dynamic，host allowlist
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
    // WB（SEC-1）：inline event handler 全擋（React 用 addEventListener，
    // Next/next-themes/sonner/GA 用 <script>/<style> 元素，不受影響）
    ["script-src-attr", ["'none'"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", imgSrc],
    // WB（SEC-1）：全站無 <video>/<audio>，media 全擋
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

// WR（SEC-1）：Report-Only 版，與強制版共用指令產生、僅 script-src 不同。
function buildReportOnlyCsp({ nonce, ...options } = {}) {
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    throw new Error("buildReportOnlyCsp: nonce 格式不合法（需 base64 字元集、至少 22 字元）");
  }
  // AEY（#22）：report-uri 只加在 Report-Only 版（理由見檔頭）。
  // 同源相對路徑，經 next.config rewrites 轉後端 /api/csp-report；
  // 後端 origin 未設定（rewrites 為空）時報告會 404，不影響頁面。
  return `${serialize(buildDirectives({ ...options, nonce }))}; report-uri /api/csp-report`;
}

// 第 6 輪審查 VR（SEC-8）：全站安全標頭集中在此純函式，next.config 與
// 測試共用同一份，避免標頭寫在 config 裡測不到。Permissions-Policy 只
// 關本站用不到的功能（相機/麥克風/定位/付款/USB 全站無使用點）；
// clipboard、fullscreen 等預設 self 的功能不動，避免擋正常操作。
// Report-Only 標頭不在此清單：nonce 每請求不同，由 proxy.ts 產生送出。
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

module.exports = { buildCsp, buildReportOnlyCsp, buildSecurityHeaders };
