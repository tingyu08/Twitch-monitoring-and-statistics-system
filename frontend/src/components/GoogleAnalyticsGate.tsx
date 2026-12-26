"use client";

/**
 * GA 同意閘門（已定案：預設要求同意）
 *
 * 有 NEXT_PUBLIC_GA_ID 才可能載入，且預設等同意訊號才載入；
 * NEXT_PUBLIC_GA_REQUIRE_CONSENT=false 是唯一退回「設了就載入」
 * 的方式（不建議，與隱私政策矛盾）。同意訊號用專屬 localStorage
 * key ga_consent：同意橫幅「接受全部」（文案點名 GA）或設定頁
 * GA 開關開啟時寫入並 dispatch 事件；自訂隱私選擇不寫（不同
 * 目的）。匿名訪客無同意 UI、不載入。登出會清 localStorage，
 * 重新登入後 GA 維持不載入，避免共用電腦沿用前一人的同意。
 */
import Script from "next/script";
import { useEffect, useState } from "react";

export const GA_CONSENT_STORAGE_KEY = "ga_consent";
export const GA_CONSENT_EVENT = "ga-consent-granted";

export function shouldLoadGa(requireConsent: boolean, storedConsent: string | null): boolean {
  if (!requireConsent) return true;
  return storedConsent === "granted";
}

export function grantGaConsent(gaId?: string): void {
  localStorage.setItem(GA_CONSENT_STORAGE_KEY, "granted");
  // 同頁先撤回再授權：清掉 revoke 設的停用旗標，GA 才會恢復
  // （進頁已授權時 gate 不註冊監聽，靠這裡清，不能只靠 gate）。
  if (gaId) {
    delete (window as unknown as Record<string, unknown>)[`ga-disable-${gaId}`];
  }
  window.dispatchEvent(new Event(GA_CONSENT_EVENT));
}

/** 撤回 GA 同意：移除訊號、停用已載入的 GA、刪 _ga* cookie。 */
export function revokeGaConsent(gaId: string): void {
  localStorage.removeItem(GA_CONSENT_STORAGE_KEY);
  (window as unknown as Record<string, unknown>)[`ga-disable-${gaId}`] = true;
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0]?.trim();
    if (name && (name === "_ga" || name.startsWith("_ga_") || name === "_gid")) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.${window.location.hostname}`;
    }
  }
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
  }, [requireConsent, gaId]);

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
