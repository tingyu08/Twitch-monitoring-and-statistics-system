"use client";

import dynamic from "next/dynamic";

import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";

const ConsentBannerWrapper = dynamic(
  () =>
    import("@/features/privacy/components/ConsentBanner").then((mod) => mod.ConsentBannerWrapper),
  // ABQ：元件 fixed bottom 且可能不顯示，in-flow fallback 會造成假
  // 佔位。明寫 null 鎖意圖。AET（#72）：本元件改掛 [locale] layout
  // 的 NextIntlClientProvider 內，banner 文案走 i18n。
  { ssr: false, loading: () => null }
);

export function ConsentBannerClient() {
  // ABX：chunk 載入失敗原本冒泡 global-error 整站掛。局部 boundary
  // 靜默接住（失敗不寫 consent 紀錄，下次載入會再問），回報
  // boundary="global"（layout 層錯誤同層 error.tsx 接不到）。
  return (
    <SectionErrorBoundary section="consent-banner" boundary="global" fallback={null}>
      <ConsentBannerWrapper />
    </SectionErrorBoundary>
  );
}
