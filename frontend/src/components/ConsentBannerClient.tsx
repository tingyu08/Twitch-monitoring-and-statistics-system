"use client";

import dynamic from "next/dynamic";

const ConsentBannerWrapper = dynamic(
  () =>
    import("@/features/privacy/components/ConsentBanner").then((mod) => mod.ConsentBannerWrapper),
  // ABQ：元件 fixed bottom 且可能不顯示，in-flow fallback 會造成假
  // 佔位；且本元件在 root layout、NextIntlClientProvider 之外，
  // fallback 若呼叫 useTranslations 會直接拋錯。明寫 null 鎖意圖。
  { ssr: false, loading: () => null }
);

export function ConsentBannerClient() {
  return <ConsentBannerWrapper />;
}
