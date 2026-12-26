import type { ReactNode } from "react";
import { headers } from "next/headers";
import { Providers } from "@/components/Providers";
import "./globals.css";

// Google Analytics（同意閘門預設啟用：未同意不載入）
import { GoogleAnalyticsGate } from "@/components/GoogleAnalyticsGate";

// Font Optimization with next/font
import { Inter } from "next/font/google";
import { NotoSansTcFontLoader } from "@/components/NotoSansTcFontLoader";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

// 中文字型不在此靜態載入：@font-face 切片宣告約 103KB raw，
// 改由 NotoSansTcFontLoader hydration 後動態載入（見
// lib/noto-sans-tc-font.ts），首繪先用 globals.css 的系統
// 字型堆疊預設值。
export const metadata = {
  title: "Twitch 實況監控與統計平台",
  description: "Streamer Analytics Dashboard",
  manifest: "/manifest.json",
};

import { Toaster } from "@/components/ui/sonner";

export default async function RootLayout({ children }: { children: ReactNode }) {
  // proxy 每請求產生的 CSP nonce，傳給 next-themes/GA 的
  // inline script（強制 nonce 定案見 frontend/csp.js）。
  // 讀 headers() 使全站 HTML 動態、無法靜態快取：已定案安全
  // 優先於靜態化，靜態資產仍走 immutable 快取。
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="zh-Hant" suppressHydrationWarning className={inter.variable}>
      <head>
        {/* 防止 FOUC (Flash of Unstyled Content) */}

        <meta name="theme-color" content="#0e0e10" />
      </head>
      <body className={`theme-transition font-sans`}>
        <NotoSansTcFontLoader />
        <Providers nonce={nonce}>
          {children}
          <Toaster />
          {/* ConsentBanner 移至 [locale] layout 的
              NextIntlClientProvider 內，文案 i18n 才有 provider。 */}
        </Providers>
        {process.env.NEXT_PUBLIC_GA_ID && (
          <GoogleAnalyticsGate
            gaId={process.env.NEXT_PUBLIC_GA_ID}
            nonce={nonce}
            requireConsent={process.env.NEXT_PUBLIC_GA_REQUIRE_CONSENT !== "false"}
          />
        )}
      </body>
    </html>
  );
}
