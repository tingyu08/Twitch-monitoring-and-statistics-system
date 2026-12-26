"use client";

import { useSearchParams, useRouter } from "next/navigation";
import { useEffect, useState, Suspense } from "react";
import { useTranslations, useLocale } from "next-intl";
import { useAuthSession } from "@/features/auth/AuthContext";
import { startLoginRedirect } from "@/lib/api/auth";
import { ThemeToggle } from "@/features/theme";
import LocaleSwitcher from "@/components/LocaleSwitcher";

function LandingPageContent() {
  const t = useTranslations();
  const locale = useLocale();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user, loading, authUnknown, authRateLimited } = useAuthSession();
  const authError = searchParams.get("authError");
  const [loginBlocked, setLoginBlocked] = useState(false);

  // 如果已登入，導向儀表板切換頁（保持當前語言）
  useEffect(() => {
    if (!loading && user) {
      router.push(`/${locale}/dashboard/viewer`);
    }
  }, [loading, user, router, locale]);

  const handleLogin = async (mode: "viewer" | "streamer" = "viewer") => {
    // logout_pending 時先補撤銷，失敗留在首頁保留旗標重試
    if (!(await startLoginRedirect(mode))) {
      setLoginBlocked(true); // 補撤銷失敗要提示，不可無反應
    }
  };

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <p className="text-purple-700 dark:text-purple-300">{t("common.loading")}</p>
      </main>
    );
  }

  if (user) {
    return null; // 正在導向
  }

  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-6 px-4">
      {/* 右上角控制項 */}
      <div className="absolute top-4 right-4 flex items-center gap-3">
        <LocaleSwitcher />
        <ThemeToggle />
      </div>

      <h1 className="text-3xl font-bold text-center text-purple-900 dark:text-white drop-shadow-sm">
        {t("home.title")}
      </h1>
      <p className="text-purple-700 dark:text-purple-300 text-center max-w-lg">
        {t("home.description")}
      </p>

      {authError && (
        <div className="bg-red-100 dark:bg-red-900/30 border border-red-400 dark:border-red-700 text-red-700 dark:text-red-300 px-4 py-3 rounded mb-4 max-w-md">
          <p className="font-bold mb-2">{t("home.loginFailed")}</p>
          <p className="text-sm">
            {authError === "authorization_failed" || authError === "access_denied"
              ? t("home.authErrors.authorizationFailed")
              : ["callback_exception", "server_error", "no_code", "state_mismatch"].includes(
                    authError
                  )
                ? t("home.authErrors.callbackException")
                : authError === "invalid_grant"
                  ? t("home.authErrors.invalidGrant")
                  : authError === "server_config" // DB
                    ? t("home.authErrors.serverConfig")
                    : authError === "exchange_failed" // 交換失敗/逾時
                      ? t("home.authErrors.exchangeFailed")
                      : authError === "account_state_changed" // 登入途中帳號狀態改變
                        ? t("home.authErrors.accountStateChanged")
                        : t("home.authErrors.unknown")}
          </p>
        </div>
      )}

      <div className="w-full max-w-md theme-card p-6 shadow-sm space-y-4">
        <p className="text-sm text-gray-600 dark:text-gray-300 text-center">
          {t("home.loginHint")}
        </p>
        {loginBlocked && (
          <p className="text-sm text-red-700 dark:text-red-200 text-center">
            {t("home.logoutPendingRetry")}
          </p>
        )}
        {authUnknown && !authRateLimited ? (
          <p className="text-center text-sm">{t("common.authUnknownRetry")}</p>
        ) : (
          <>
            <button
              type="button"
              onClick={() => handleLogin("viewer")}
              className="w-full px-4 py-3 rounded theme-btn-primary"
            >
              {t("home.loginButton")}
            </button>
            <button
              type="button"
              onClick={() => handleLogin("streamer")}
              className="w-full px-4 py-3 rounded border border-purple-400 text-purple-700 dark:text-purple-300"
            >
              {t("home.streamerLoginButton")}
            </button>
          </>
        )}
      </div>
    </main>
  );
}

export default function LandingPage() {
  const t = useTranslations();

  return (
    <Suspense
      fallback={
        <main className="min-h-screen flex items-center justify-center">
          <p className="text-purple-700 dark:text-purple-300">{t("common.loading")}</p>
        </main>
      }
    >
      <LandingPageContent />
    </Suspense>
  );
}
