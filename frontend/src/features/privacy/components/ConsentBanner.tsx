"use client";

import React, { useState, useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { HttpClientError, httpClient } from "@/lib/api/httpClient";
import { isHasConsentResponse } from "@/lib/api/privacy";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { grantGaConsent } from "@/components/GoogleAnalyticsGate";
import { CONSENT_GRANTED_EVENT } from "@/lib/consent-event";

export function isHttpClient401Instance(error: unknown) {
  return error instanceof HttpClientError && error.status === 401;
}

export function isUnauthorizedConsentError(error: unknown) {
  return isHttpClient401Instance(error);
}

export function buildConsentBannerHandlers(args: {
  router: { push: (path: string) => void };
  setShowBanner: (value: boolean) => void;
}) {
  const handleDecline = () => {
    sessionStorage.setItem("consent_banner_declined", "true");
    args.setShowBanner(false);
  };

  const handleCustomize = () => {
    localStorage.setItem("consent_banner_shown", "true");
    args.setShowBanner(false);
    args.router.push("/dashboard/viewer/settings?mode=privacy");
  };

  return { handleCustomize, handleDecline };
}

// 伺服器有回應（帶 status）就不是連線問題，依狀態說明原因；其餘才請使用者
// 檢查連線。本站限流的時間窗最長 15 分鐘，期間重試只會繼續失敗，所以
// 說明等多久，讀不到 Retry-After 時退回一般限流文案。
function formatAcceptError(
  error: unknown,
  t: ReturnType<typeof useTranslations>,
  apiErrorMessage: ReturnType<typeof useApiErrorMessage>
): string {
  const { status, retryAfterMs } = (error ?? {}) as Partial<HttpClientError>;
  if (status === undefined) return t("acceptFailed");
  const minutes = Math.ceil((retryAfterMs ?? 0) / 60_000);
  return status === 429 && minutes > 0
    ? t("acceptRateLimited", { minutes })
    : apiErrorMessage(error);
}

interface ConsentBannerProps {
  onAcceptAll: () => void;
  onCustomize: () => void;
  onDecline?: () => void;
  // 接受失敗的可見提示與進行中狀態。
  acceptError?: string | null;
  accepting?: boolean;
  // 401（登入失效）重試無意義，按鈕停用只顯示提示。
  acceptRetryable?: boolean;
}

export function ConsentBanner({
  onAcceptAll,
  onCustomize,
  onDecline,
  acceptError = null,
  accepting = false,
  acceptRetryable = true,
}: ConsentBannerProps) {
  // 文案走 i18n（zh-TW/en），不再中文寫死。本元件掛在
  // [locale] layout 的 NextIntlClientProvider 內（見 ConsentBannerClient）。
  const t = useTranslations("common.consentBanner");
  const locale = useLocale();
  return (
    <div className="fixed bottom-0 left-0 right-0 bg-gray-900 border-t border-gray-700 shadow-lg z-50">
      <div className="max-w-6xl mx-auto px-4 py-6">
        <div className="flex flex-col md:flex-row items-center gap-6">
          <div className="flex-1 text-gray-300">
            <h3 className="text-lg font-semibold text-white mb-2">{t("title")}</h3>
            <p className="text-sm">{t("body")}</p>
            <p className="text-sm mt-2">
              <a
                href={`/${locale}/privacy-policy`}
                className="text-purple-400 underline hover:text-purple-300"
              >
                {t("privacyPolicy")}
              </a>
            </p>
            {acceptError ? (
              <p role="alert" className="text-sm mt-3 text-red-400">
                {acceptError}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <button
              onClick={onAcceptAll}
              disabled={accepting || !acceptRetryable}
              className="px-6 py-3 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors"
            >
              {accepting ? t("accepting") : acceptError ? t("retryAccept") : t("acceptAll")}
            </button>
            {onDecline ? (
              <button
                onClick={onDecline}
                disabled={accepting}
                className="px-6 py-3 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors"
              >
                {t("decline")}
              </button>
            ) : null}
            <button
              onClick={onCustomize}
              // 送出期間停用自訂：晚到的 opt-all 會覆蓋使用者在設定頁的選擇。
              disabled={accepting}
              className="px-6 py-3 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors"
            >
              {t("customize")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * ConsentBanner 包裝器 - 處理顯示邏輯
 */
export function ConsentBannerWrapper() {
  const router = useRouter();
  const pathname = usePathname();
  const t = useTranslations("common.consentBanner");
  const apiErrorMessage = useApiErrorMessage();
  const [showBanner, setShowBanner] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [acceptRetryable, setAcceptRetryable] = useState(true);
  const acceptingRef = useRef(false);

  useEffect(() => {
    const checkConsent = async () => {
      try {
        // 先問 API 再看 localStorage。舊順序下同一瀏覽器
        // 換帳號、刪帳重註冊、或 explicit 模式按「自訂設定」（不寫
        // consentedAt）後，橫幅永遠不再出現，使用者卡在未同意狀態。
        // login 模式 hasConsent 恆 true，行為不變，只是多一次查詢。
        // Check API for consent record
        // httpClient handles base URL and credentials automatically
        const data = await httpClient<{ hasConsent: boolean }>("/api/viewer/pref/status", {
          silentStatuses: [401],
          validate: isHasConsentResponse,
        });

        // 暫不同意只隱藏本次工作階段；同意頁本身不顯示橫幅。
        if (
          !data.hasConsent &&
          sessionStorage.getItem("consent_banner_declined") !== "true" &&
          !window.location.pathname.includes("/auth/viewer/consent")
        ) {
          setShowBanner(true);
        }
      } catch (error) {
        if (isUnauthorizedConsentError(error)) {
          return;
        }
        console.error("無法檢查同意狀態:", error);
      } finally {
        setIsLoading(false);
      }
    };

    void checkConsent();
    const onGranted = () => setShowBanner(false);
    window.addEventListener(CONSENT_GRANTED_EVENT, onGranted);
    return () => window.removeEventListener(CONSENT_GRANTED_EVENT, onGranted);
  }, []);

  const handleAcceptAll = async () => {
    // 防連點；失敗可見提示且可重試，不寫 localStorage、
    // 不隱藏 banner，讓使用者可重試。
    if (acceptingRef.current) return;
    acceptingRef.current = true;
    setAccepting(true);
    setAcceptError(null);
    try {
      await httpClient("/api/viewer/pref/opt-all", {
        method: "POST",
      });

      localStorage.setItem("consent_banner_shown", "true");
      // 接受全部文案點名 GA，一併授權（專屬 key，與
      // banner_shown 分開；自訂設定路徑不寫，設定頁另有 GA 開關）
      grantGaConsent(process.env.NEXT_PUBLIC_GA_ID);
      window.dispatchEvent(new Event(CONSENT_GRANTED_EVENT));
      setShowBanner(false);
    } catch (error) {
      console.error("接受同意失敗:", error);
      setAcceptError(formatAcceptError(error, t, apiErrorMessage));
      setAcceptRetryable(!isUnauthorizedConsentError(error));
    } finally {
      acceptingRef.current = false;
      setAccepting(false);
    }
  };

  const handleCustomize = () => {
    buildConsentBannerHandlers({
      router,
      setShowBanner,
    }).handleCustomize();
  };

  const handleDecline = () => {
    buildConsentBannerHandlers({
      router,
      setShowBanner,
    }).handleDecline();
  };

  if (isLoading || !showBanner || pathname?.includes("/auth/viewer/consent")) {
    return null;
  }

  return (
    <ConsentBanner
      onAcceptAll={handleAcceptAll}
      onCustomize={handleCustomize}
      onDecline={handleDecline}
      acceptError={acceptError}
      accepting={accepting}
      acceptRetryable={acceptRetryable}
    />
  );
}
