import createNextIntlPlugin from "next-intl/plugin";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const withNextIntl = createNextIntlPlugin("./src/i18n.ts");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Production: Remove console.log but keep console.error and console.warn for monitoring
  compiler: {
    removeConsole:
      process.env.NODE_ENV === "production"
        ? { exclude: ["error", "warn"] }
        : false,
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
  // 第 6 輪審查 CI：防點擊劫持，全路徑禁止被任何來源以 iframe 嵌入
  //（已 grep 確認前端/extension 沒有合法的 iframe 嵌入需求）。
  // X-Frame-Options 給舊瀏覽器，CSP frame-ancestors 給新瀏覽器；只加這一條指令，
  // 不影響其他資源載入。
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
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
