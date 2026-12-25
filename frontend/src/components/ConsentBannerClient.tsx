"use client";

import dynamic from "next/dynamic";

import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";

const ConsentBannerWrapper = dynamic(
  () =>
    import("@/features/privacy/components/ConsentBanner").then((mod) => mod.ConsentBannerWrapper),
  // ABQ：元件 fixed bottom 且可能不顯示，in-flow fallback 會造成假
  // 佔位；且本元件在 root layout、NextIntlClientProvider 之外，
  // fallback 若呼叫 useTranslations 會直接拋錯。明寫 null 鎖意圖。
  { ssr: false, loading: () => null }
);

export function ConsentBannerClient() {
  // ABX：本元件在 root layout，chunk 載入失敗原本冒泡 global-error
  // 整站掛。局部 boundary 靜默接住（intl provider 外不能
  // useTranslations 顯示文案；API 失敗時 banner 本來就只記 log 不
  // 顯示，有前例；失敗不寫 consent 紀錄，下次載入會再問），
  // 回報 boundary="global"（沒被接住時會冒到的層）。
  return (
    <SectionErrorBoundary section="consent-banner" boundary="global" fallback={null}>
      <ConsentBannerWrapper />
    </SectionErrorBoundary>
  );
}
