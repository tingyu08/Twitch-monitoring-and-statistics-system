import type { ReactNode } from "react";
import { headers } from "next/headers";
import { Providers } from "@/components/Providers";
import "./globals.css";

// Google Analytics（同意閘門機制，預設不啟用、行為不變）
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
  // inline script（Report-Only 先行，見 frontend/csp.js）。
  // 讀 headers() 使全站動態、無法靜態快取；
  // [locale] 已補 setRequestLocale 移除第二個動態來源，實測拿掉本行
  // 後 [locale] 幾乎全數可 SSG，但靜態 HTML 無法帶 per-request nonce，
  // 與強制 CSP nonce 路線根本衝突。取捨併入待使用者決策 #22（見
  // csp.js 檔頭），本批不預判、不自行切換。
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
            requireConsent={process.env.NEXT_PUBLIC_GA_REQUIRE_CONSENT === "true"}
          />
        )}
      </body>
    </html>
  );
}
