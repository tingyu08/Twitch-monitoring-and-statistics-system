import type { ReactNode } from "react";
import { headers } from "next/headers";
import { Providers } from "@/components/Providers";
import "./globals.css";

// Google Analytics（AEY #28：同意閘門機制，預設不啟用、行為不變）
import { GoogleAnalyticsGate } from "@/components/GoogleAnalyticsGate";

// Font Optimization with next/font
import { Inter, Noto_Sans_TC } from "next/font/google";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

// ADW（rescore-2 #17）：不指定 weight 改用 variable font（100–900）。
// 舊寫法 weight 400/700 讓 Google 回傳兩組 unicode-range 切片宣告、
// 指向同一批 woff2，font CSS 206KB raw / gzip 74KB 每頁必載；
// variable 只剩一組宣告，實測 103KB raw / gzip 35KB（約減半），
// 下載的 woff2 切片不變。副作用：font-medium/semibold/extrabold 的
// 中文由就近字重（500→400、600/800→700）改為真字重，與 Inter
// （本就是 variable）混排時字重一致。
const notoSansTC = Noto_Sans_TC({
  subsets: ["latin"],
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
  // inline script（Report-Only 先行，見 frontend/csp.js）。
  // ADW（rescore-2 #18）：讀 headers() 使全站動態、無法靜態快取；
  // [locale] 已補 setRequestLocale 移除第二個動態來源，實測拿掉本行
  // 後 [locale] 幾乎全數可 SSG，但靜態 HTML 無法帶 per-request nonce，
  // 與強制 CSP nonce 路線根本衝突。取捨併入待使用者決策 #22（見
  // csp.js 檔頭），本批不預判、不自行切換。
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
          {/* AET（#72）：ConsentBanner 移至 [locale] layout 的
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
