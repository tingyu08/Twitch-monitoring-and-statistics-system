import createNextIntlPlugin from "next-intl/plugin";
import csp from "./csp.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const withNextIntl = createNextIntlPlugin("./src/i18n.ts");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Production: Remove console.log but keep console.error and console.warn for monitoring
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error", "warn"] } : false,
  },
  experimental: {
    serverActions: {
      allowedOrigins: ["localhost:3000", "app.localhost:3000"],
    },
  },
  turbopack: {
    // In this npm workspace setup, Next.js is hoisted to the monorepo root.
    // Point Turbopack at the shared parent so it can resolve hoisted packages.
    root: path.join(__dirname, ".."),
  },
  // 第 6 輪審查 CI：防點擊劫持（X-Frame-Options + frame-ancestors）。
  // 第 6 輪審查 UB：完整靜態 CSP（見 csp.js 盤點註解）；後端 origin 取
  // NEXT_PUBLIC_BACKEND_URL（Socket.IO 直連用，改 env 需重新 build 才生效）。
  // 第 6 輪審查 VR（SEC-8）：nosniff / Referrer-Policy / Permissions-Policy
  // 一併由 csp.js 的 buildSecurityHeaders 產生，測試驗同一份清單。
  // 第 6 輪審查 WR（SEC-1）：nonce 版 CSP 以 Report-Only 由 src/proxy.ts
  // 每請求送出，此處強制版保留不變（切換條件見 csp.js 檔頭）。
  async headers() {
    return [
      {
        source: "/:path*",
        headers: csp.buildSecurityHeaders({
          isDev: process.env.NODE_ENV !== "production",
          backendUrl: process.env.NEXT_PUBLIC_BACKEND_URL,
          gaId: process.env.NEXT_PUBLIC_GA_ID,
        }),
      },
    ];
  },
  async rewrites() {
    // 與 src/lib/server/backend-url.ts 的 resolveBackendOrigin 保持相同順序
    // 與 origin 正規化（next.config 無法 import TS util，兩邊互相註明）。
    const candidates = [
      process.env.BACKEND_URL,
      process.env.NEXT_PUBLIC_BACKEND_URL,
      process.env.NEXT_PUBLIC_API_BASE_URL,
      process.env.NEXT_PUBLIC_API_URL,
    ];
    let backendUrl = "";
    for (const candidate of candidates) {
      const value = candidate?.trim();
      if (!value) continue;
      try {
        backendUrl = new URL(value).origin;
        break;
      } catch {
        continue;
      }
    }
    if (!backendUrl && process.env.NODE_ENV !== "production") {
      backendUrl = "http://localhost:4000";
    }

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
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "static-cdn.jtvnw.net",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "ui-avatars.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "vod-secure.twitch.tv",
        pathname: "/**",
      },
    ],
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
