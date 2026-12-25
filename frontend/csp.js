// 第 6 輪審查 UB（code review 缺點：CSP）：前端原本只有 frame-ancestors。
// 靜態 CSP（無 nonce）：Next/next-themes/GA init 與 sonner 需要 inline script/style，
// 故保留 'unsafe-inline'；主要效果是限制外部腳本、連線、iframe、object、base。
// 第 6 輪審查 WB（SEC-1）：評估 nonce + strict-dynamic——2026-12-25 next build
// 實測 [locale] 全路由已是 ƒ 動態（next-intl getMessages 讀 header），nonce 的
// 動態化代價其實已付；但出錯即全站白屏、e2e 只跑 dev 驗不到 production CSP、
// GA 是否啟用待使用者決策，故本批不直接上 nonce，先以 script-src-attr 'none'
// 擋 inline event handler 注入（<img onerror> 型）、media-src 'none' 收緊。
// 殘餘風險：'unsafe-inline' 仍允許 <script> 注入（目前無注入點，屬縱深防禦）。
// 重評/上 nonce 觸發條件：GA 定案、出現 dangerouslySetInnerHTML 或使用者 HTML、
// 或有 production e2e 可驗 CSP；屆時先 Report-Only 再切換。分路由 nonce 不做：
// CSP 於文件載入時固定，軟導航進 dashboard 會沿用首頁寬鬆政策而不生效。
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

function buildCsp({ isDev = false, backendUrl = null, gaId = null } = {}) {
  const backendOrigin = originOf(backendUrl);
  const scriptSrc = ["'self'", "'unsafe-inline'"];
  const imgSrc = ["'self'", "data:"];
  const connectSrc = ["'self'"];
  if (gaId) {
    scriptSrc.push("https://www.googletagmanager.com");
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
  const directives = [
    ["default-src", ["'self'"]],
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
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

// 第 6 輪審查 VR（SEC-8）：全站安全標頭集中在此純函式，next.config 與
// 測試共用同一份，避免標頭寫在 config 裡測不到。Permissions-Policy 只
// 關本站用不到的功能（相機/麥克風/定位/付款/USB 全站無使用點）；
// clipboard、fullscreen 等預設 self 的功能不動，避免擋正常操作。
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

module.exports = { buildCsp, buildSecurityHeaders };
