"use client";

/**
 * GA 同意閘門（第 6 輪審查 AEY，rescore-2 #28 工程準備）
 *
 * 現況：有 NEXT_PUBLIC_GA_ID 就載入 GA，不看同意。是否改為同意後
 * 才載入與 #21 GDPR 同意模式連動，待使用者拍板，本批只備機制：
 * NEXT_PUBLIC_GA_REQUIRE_CONSENT 未設或非 "true" 時行為與現行
 * 完全相同（直接載入）；設為 "true" 時等同意訊號才載入。
 *
 * 同意訊號用專屬 localStorage key ga_consent（同意橫幅「接受全部」
 * 時寫入並 dispatch 事件），不用 consent_banner_shown——後者按
 * 「自訂設定」也會寫、且不代表同意 GA（Claude 辯論指出）。
 * 已知缺口（開啟前須與 #21 一起決定，見
 * docs/technical/pending-decisions.md）：匿名訪客看不到橫幅、
 * 永遠不載 GA；自訂設定路徑不寫 ga_consent；撤回同意不清除；
 * 橫幅文案未提 GA。
 */
import { GoogleAnalytics } from "@next/third-parties/google";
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
  nonce?: string;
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
  return <GoogleAnalytics gaId={gaId} nonce={nonce} />;
}
