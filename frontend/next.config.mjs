import createNextIntlPlugin from "next-intl/plugin";
import csp from "./csp.js";
import backendUrlModule from "./backend-url.js";
import imageHosts from "./image-hosts.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const withNextIntl = createNextIntlPlugin("./src/i18n.ts");

// 後端位址統一解析（backend-url.js，與 src/lib/backend-url
// 同一份）。公開順序供 CSP/socket，server 順序多 BACKEND_URL 優先。
const publicBackendUrl = backendUrlModule.resolveBackendUrl(
  [
    process.env.NEXT_PUBLIC_BACKEND_URL,
    process.env.NEXT_PUBLIC_API_BASE_URL,
    process.env.NEXT_PUBLIC_API_URL,
  ],
  process.env.NODE_ENV
);
const serverBackendUrl = backendUrlModule.resolveBackendUrl(
  [
    process.env.BACKEND_URL,
    process.env.NEXT_PUBLIC_BACKEND_URL,
    process.env.NEXT_PUBLIC_API_BASE_URL,
    process.env.NEXT_PUBLIC_API_URL,
  ],
  process.env.NODE_ENV
);
// production 缺設定要在建置/啟動期就看見，不要等推播無聲失效才發現。
if (process.env.NODE_ENV === "production" && !serverBackendUrl) {
  console.warn(
    "[backend-url] production 未設定後端位址（BACKEND_URL / NEXT_PUBLIC_BACKEND_URL / " +
      "NEXT_PUBLIC_API_BASE_URL / NEXT_PUBLIC_API_URL）：/api rewrites 與即時推播將失效。"
  );
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Production: Remove console.log but keep console.error and console.warn for monitoring
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error", "warn"] } : false,
  },
  experimental: {
    // Turbopack 預設 minChunkSize 20000：小於門檻的共用模組
    // （recharts Line/Legend、react-query、next/link 與
    // next/image 執行期等）不獨立成 chunk，而是被複製進每個
    // 使用它的 chunk，chunks 總量因此膨脹（實測 683.9KB）。
    // 降到 12000 讓這些模組獨立共用，總量降至約 643.5KB；
    // 代價是 chunk 數增加（60→72）、dashboard 路由 first-load
    // 各增約 3KB（仍在預算內，見 scripts/check-bundle-budget.js
    // 檔頭實測）。再降（8000）first-load 會超標、升回 13000
    // 總量跳回約 678KB，調整前須重新實測三個指標。
    turbopackChunking: { minChunkSize: 12000 },
    serverActions: {
      allowedOrigins: ["localhost:3000", "app.localhost:3000"],
    },
  },
  turbopack: {
    // In this npm workspace setup, Next.js is hoisted to the monorepo root.
    // Point Turbopack at the shared parent so it can resolve hoisted packages.
    root: path.join(__dirname, ".."),
  },
  // 防點擊劫持（X-Frame-Options + frame-ancestors）。
  // 完整靜態 CSP（見 csp.js 盤點註解）；後端 origin 走
  // 統一公開順序（與 socket 一致，改 env 需重新 build 才生效）。
  // nosniff / Referrer-Policy / Permissions-Policy
  // 一併由 csp.js 的 buildSecurityHeaders 產生，測試驗同一份清單。
  // nonce 強制版 CSP 由 src/proxy.ts 每請求送出並覆蓋此處；
  // 此靜態版只作 proxy 覆蓋不到路徑的底線（定案見 csp.js 檔頭）。
  async headers() {
    return [
      {
        source: "/:path*",
        headers: csp.buildSecurityHeaders({
          isDev: process.env.NODE_ENV !== "production",
          backendUrl: publicBackendUrl,
          gaId: process.env.NEXT_PUBLIC_GA_ID,
        }),
      },
    ];
  },
  async rewrites() {
    // 統一解析 serverBackendUrl（見檔頭），production
    // 缺設定已在載入期 console.warn，此處回空 rewrites。
    const backendUrl = serverBackendUrl;
    if (!backendUrl) {
      return [];
    }

    return [
      {
        source: "/api/:path*",
        destination: `${backendUrl}/api/:path*`,
      },
      {
        source: "/auth/:path*",
        destination: `${backendUrl}/auth/:path*`,
      },
    ];
  },
  // 白名單本體在 image-hosts.js（盤點與測試見該檔），
  // 此處只接線，勿內嵌清單或另加 domains（測試鎖住此形狀）。
  images: {
    remotePatterns: imageHosts.remotePatterns,
  },
  webpack: (config) => {
    config.infrastructureLogging = {
      level: "error",
    };
    return config;
  },
};

// 應用 next-intl 插件
export default withNextIntl(nextConfig);
