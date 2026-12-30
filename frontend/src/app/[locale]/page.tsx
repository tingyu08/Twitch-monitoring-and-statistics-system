"use client";

import { useSearchParams, useRouter } from "next/navigation";
import { useEffect, useState, Suspense } from "react";
import { useTranslations, useLocale } from "next-intl";
import { useAuthSession } from "@/features/auth/AuthContext";
import { startLoginRedirect } from "@/lib/api/auth";
import { ThemeToggle } from "@/features/theme";
import LocaleSwitcher from "@/components/LocaleSwitcher";

// 已登入時帶錯誤代碼回首頁，多半是升級或重新授權未完成而原登入還在：
// 文案不可叫使用者重新登入，也不可斷言授權失敗（後端可能已寫入
// 成功、只是回應逾時），只引導回儀表板確認是否仍有授權提示。授權
// 提示在實況主頁與觀眾頁都有，不可只指向其中一頁。
function loggedInAuthErrorMessageKey(authError: string): string {
  if (authError === "access_denied") {
    return "home.authErrorsLoggedIn.cancelled";
  }
  if (authError === "server_config") {
    return "home.authErrorsLoggedIn.serverConfig";
  }
  return "home.authErrorsLoggedIn.generic";
}

function LoggedInAuthErrorPanel({ authError }: { authError: string }) {
  const t = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const cancelled = authError === "access_denied";

  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-6 px-4">
      <div className="absolute top-4 right-4 flex items-center gap-3">
        <LocaleSwitcher />
        <ThemeToggle />
      </div>

      <h1 className="text-3xl font-bold text-center text-purple-900 dark:text-white drop-shadow-sm">
        {t("home.title")}
      </h1>

      <div
        role={cancelled ? "status" : "alert"}
        className={
          cancelled
            ? "bg-amber-50 dark:bg-amber-950 border border-amber-400 dark:border-amber-600 text-amber-800 dark:text-amber-300 px-4 py-3 rounded max-w-md"
            : "bg-red-100 dark:bg-red-900/30 border border-red-400 dark:border-red-700 text-red-700 dark:text-red-300 px-4 py-3 rounded max-w-md"
        }
      >
        <p className="font-bold mb-2">{t("home.authorizationIncomplete")}</p>
        <p className="text-sm">{t(loggedInAuthErrorMessageKey(authError))}</p>
      </div>

      <div className="w-full max-w-md space-y-4">
        {/* 用 replace 離開錯誤頁：重試成功後按上一頁不可又回到失敗提示 */}
        <button
          type="button"
          onClick={() => router.replace(`/${locale}/dashboard/streamer`)}
          className="w-full px-4 py-3 rounded theme-btn-primary"
        >
          {t("nav.streamerDashboard")}
        </button>
        <button
          type="button"
          onClick={() => router.replace(`/${locale}/dashboard/viewer`)}
          className="w-full px-4 py-3 rounded border border-purple-400 text-purple-700 dark:text-purple-300"
        >
          {t("nav.viewerDashboard")}
        </button>
      </div>
    </main>
  );
}

function LandingPageContent() {
  const t = useTranslations();
  const locale = useLocale();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user, loading, authUnknown, authRateLimited } = useAuthSession();
  const authError = searchParams.get("authError");
  const [loginBlocked, setLoginBlocked] = useState(false);

  // 如果已登入，導向儀表板切換頁（保持當前語言）；帶錯誤代碼時
  // 先停在首頁顯示提示，否則升級授權失敗會被無聲吞掉
  useEffect(() => {
    if (!loading && user && !authError) {
      router.push(`/${locale}/dashboard/viewer`);
    }
  }, [loading, user, authError, router, locale]);

  const handleLogin = async (mode: "viewer" | "streamer" = "viewer") => {
    // 導向登入前清掉錯誤參數：登入成功後按上一頁回到帶錯誤的
    // 首頁時，已登入狀態會把舊錯誤當成新的授權未完成顯示
    if (authError) {
      window.history.replaceState(null, "", window.location.pathname);
    }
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
    // 帶錯誤代碼時顯示授權未完成提示，等使用者自行前往儀表板
    return authError ? <LoggedInAuthErrorPanel authError={authError} /> : null;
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
          {/* 登入狀態未知時不可宣稱登入失敗或仍是登入狀態：
              交換逾時與狀態查詢失敗常同時發生，原登入可能還在 */}
          <p className="font-bold mb-2">
            {t(authUnknown ? "home.authorizationIncomplete" : "home.loginFailed")}
          </p>
          <p className="text-sm">
            {authUnknown
              ? t("home.authErrorsLoggedIn.unknownState")
              : authError === "authorization_failed" || authError === "access_denied"
                ? t("home.authErrors.authorizationFailed")
                : ["callback_exception", "server_error", "no_code", "state_mismatch"].includes(
                      authError
                    )
                  ? t("home.authErrors.callbackException")
                  : authError === "invalid_grant"
                    ? t("home.authErrors.invalidGrant")
                    : authError === "server_config"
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
