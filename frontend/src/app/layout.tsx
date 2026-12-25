import type { ReactNode } from "react";
import { Suspense } from "react";
import { headers } from "next/headers";
import { ConsentBannerClient } from "@/components/ConsentBannerClient";
import { Providers } from "@/components/Providers";
import "./globals.css";

// Google Analytics
import { GoogleAnalytics } from "@next/third-parties/google";

// Font Optimization with next/font
import { Inter, Noto_Sans_TC } from "next/font/google";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const notoSansTC = Noto_Sans_TC({
  subsets: ["latin"],
  weight: ["400", "700"],
  variable: "--font-noto-sans-tc",
  display: "swap",
  preload: false,
});

export const metadata = {
  title: "Twitch 實況監控與統計平台",
  description: "Streamer Analytics Dashboard",
  manifest: "/manifest.json",
};

import { Toaster } from "@/components/ui/sonner";

export default async function RootLayout({ children }: { children: ReactNode }) {
  // WR（SEC-1）：proxy 每請求產生的 CSP nonce，傳給 next-themes/GA 的
  // inline script（Report-Only 先行，見 frontend/csp.js）。讀 headers()
  // 使 root layout 動態化；[locale] 本已全動態，代價已付。
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html
      lang="zh-Hant"
      suppressHydrationWarning
      className={`${inter.variable} ${notoSansTC.variable}`}
    >
      <head>
        {/* 防止 FOUC (Flash of Unstyled Content) */}

        <meta name="theme-color" content="#0e0e10" />
      </head>
      <body className={`theme-transition font-sans`}>
        <Providers nonce={nonce}>
          {children}
          <Toaster />
          <Suspense fallback={null}>
            <ConsentBannerClient />
          </Suspense>
        </Providers>
        {process.env.NEXT_PUBLIC_GA_ID && (
          <GoogleAnalytics gaId={process.env.NEXT_PUBLIC_GA_ID} nonce={nonce} />
        )}
      </body>
    </html>
  );
}
