"use client";

/**
 * GA 同意閘門（工程準備）
 *
 * 現況：有 NEXT_PUBLIC_GA_ID 就載入 GA，不看同意。是否改為同意後
 * 才載入與 GDPR 同意模式連動，待使用者拍板，本批只備機制：
 * NEXT_PUBLIC_GA_REQUIRE_CONSENT 未設或非 "true" 時行為與現行
 * 完全相同（直接載入）；設為 "true" 時等同意訊號才載入。
 *
 * 同意訊號用專屬 localStorage key ga_consent（同意橫幅「接受全部」
 * 時寫入並 dispatch 事件），不用 consent_banner_shown——後者按
 * 「自訂設定」也會寫、且不代表同意 GA（Claude 辯論指出）。
 * 已知缺口（開啟前須與 GDPR 同意模式一起決定，見
 * docs/technical/pending-decisions.md）：匿名訪客看不到橫幅、
 * 永遠不載 GA；自訂設定路徑不寫 ga_consent；撤回同意不清除；
 * 橫幅文案未提 GA。
 */
import Script from "next/script";
import { useEffect, useState } from "react";

export const GA_CONSENT_STORAGE_KEY = "ga_consent";
export const GA_CONSENT_EVENT = "ga-consent-granted";

export function shouldLoadGa(requireConsent: boolean, storedConsent: string | null): boolean {
  if (!requireConsent) return true;
  return storedConsent === "granted";
}

export function GoogleAnalyticsGate({
  gaId,
  nonce,
  requireConsent,
}: {
  gaId: string;
  nonce?: string | undefined;
  requireConsent: boolean;
}) {
  const [granted, setGranted] = useState(() => !requireConsent);

  useEffect(() => {
    if (!requireConsent) return;
    if (shouldLoadGa(true, localStorage.getItem(GA_CONSENT_STORAGE_KEY))) {
      setGranted(true);
      return;
    }
    const onGrant = () => setGranted(true);
    window.addEventListener(GA_CONSENT_EVENT, onGrant);
    return () => window.removeEventListener(GA_CONSENT_EVENT, onGrant);
  }, [requireConsent]);

  if (!granted) return null;
  // 不用 @next/third-parties/google：該入口把 Maps/YouTube/GTM 一起
  // 打包進每頁 first-load，且不開放深層匯入。直接寫兩個 next/script，
  // id、內容、nonce 與原元件輸出一致，載入時機不變（僅少了原元件
  // 的 performance.mark 特性用量標記）。
  return (
    <>
      <Script
        id="_next-ga-init"
        nonce={nonce}
        dangerouslySetInnerHTML={{
          __html: `
          window['dataLayer'] = window['dataLayer'] || [];
          function gtag(){window['dataLayer'].push(arguments);}
          gtag('js', new Date());

          gtag('config', '${gaId}');`,
        }}
      />
      <Script
        id="_next-ga"
        src={`https://www.googletagmanager.com/gtag/js?id=${gaId}`}
        nonce={nonce}
      />
    </>
  );
}
