"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { AlertTriangle, RefreshCw, Home } from "lucide-react";

import { reloadPage } from "@/lib/reload-page";
import { reportClientError } from "@/lib/report-client-error";

interface ErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/**
 * Error Boundary for [locale] routes
 * Catches and displays errors in a user-friendly way
 */
// ACB：主按鈕一律整頁 reload、不呼叫 Next 的 reset。chunk 載入
// 失敗時 React.lazy 的 rejected 狀態快取在模組層，reset 只再
// throw 同一個快取 error、畫面不動；一般 render 錯誤時子樹已
// 卸載、頁面 state 本來就沒了，reset 只多保住 query 快取——
// 而壞資料若在快取裡，reset 用同一份資料再錯一次。文案本來就
// 是 error.retry「重新整理」、description 也寫請重新整理。
// props 型別保留 reset（Next 會傳），但不解構使用。
export default function Error({ error }: ErrorProps) {
  const t = useTranslations();

  useEffect(() => {
    // Log error to console in development only
    if (process.env.NODE_ENV === "development") {
      console.error("[Error Boundary]", error);
    }
    // 第 6 輪審查 VV（ERR-1）：production 回報到第一方後端端點寫入
    // logger（函式內含 prod-only、去重與上限），不再是 TODO。
    reportClientError(error, "locale");
  }, [error]);

  return (
    <main className="min-h-screen flex items-center justify-center theme-main-bg theme-text-primary p-4">
      <div className="max-w-md w-full text-center">
        {/* Error Icon */}
        <div className="mb-6 flex justify-center">
          <div className="w-20 h-20 rounded-full bg-red-100 dark:bg-red-500/20 flex items-center justify-center">
            <AlertTriangle className="w-10 h-10 text-red-600 dark:text-red-400" />
          </div>
        </div>

        {/* Error Message */}
        <h1 className="text-2xl font-bold theme-text-primary mb-2">
          {t("error.title", { defaultValue: "發生錯誤" })}
        </h1>
        <p className="theme-text-secondary mb-6">
          {t("error.description", {
            defaultValue: "頁面載入時發生錯誤，請重新整理或返回首頁。",
          })}
        </p>

        {/* Error Details (development only) */}
        {process.env.NODE_ENV === "development" && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-500/10 rounded-xl border border-red-200 dark:border-red-500/20 text-left">
            <p className="text-sm font-mono text-red-700 dark:text-red-300 break-all">
              {error.message}
            </p>
          </div>
        )}

        {/* 第 6 輪審查 DW O4：digest 不含敏感資訊、可對應 server log，production 也要顯示
            讓使用者回報；message 仍只在 development 顯示。 */}
        {error.digest && (
          <p className="text-xs theme-text-muted mb-6 break-all">Error ID: {error.digest}</p>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <button
            type="button"
            onClick={reloadPage}
            className="px-6 py-2.5 theme-btn-primary rounded-xl font-medium transition-all transform hover:-translate-y-0.5 flex items-center justify-center gap-2"
          >
            <RefreshCw className="w-4 h-4" />
            {t("error.retry", { defaultValue: "重新整理" })}
          </button>
          <a
            href="/"
            className="px-6 py-2.5 bg-gray-100 dark:bg-white/10 hover:bg-gray-200 dark:hover:bg-white/20 rounded-xl font-medium transition-all transform hover:-translate-y-0.5 flex items-center justify-center gap-2 theme-text-primary"
          >
            <Home className="w-4 h-4" />
            {t("error.home", { defaultValue: "返回首頁" })}
          </a>
        </div>
      </div>
    </main>
  );
}
