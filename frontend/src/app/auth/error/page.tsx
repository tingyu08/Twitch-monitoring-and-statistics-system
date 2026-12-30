"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { redirectToLogin } from "./navigation";

function AuthErrorContent() {
  const searchParams = useSearchParams();
  const reason = searchParams.get("reason") || "unknown";
  // 此頁在 [locale] 之外無 i18n provider，依 NEXT_LOCALE cookie 選語言
  const isEn =
    typeof document !== "undefined" && /(?:^|;\s*)NEXT_LOCALE=en(?:;|$)/.test(document.cookie);

  const errorMessages: Record<string, { title: string; description: string }> = {
    internal_error: {
      title: "內部錯誤",
      description: "認證過程中發生了內部錯誤，請稍後再試。",
    },
    authorization_failed: {
      title: "授權失敗",
      description: "無法完成 Twitch 授權，請確認您已允許所需的權限。",
    },
    callback_exception: {
      title: "回調處理失敗",
      description: "處理 Twitch 回調時發生錯誤，請重新登入。",
    },
    token_exchange_failed: {
      title: "Token 交換失敗",
      description: "無法取得存取權杖，請重新嘗試登入。",
    },
    unknown: {
      title: "未知錯誤",
      description: "發生了未知的認證錯誤，請重新嘗試。",
    },
  };

  const errorMessagesEn: Record<string, { title: string; description: string }> = {
    internal_error: {
      title: "Internal error",
      description: "An internal error occurred during authentication. Please try again later.",
    },
    authorization_failed: {
      title: "Authorization failed",
      description:
        "Twitch authorization could not be completed. Please make sure you granted the required permissions.",
    },
    callback_exception: {
      title: "Callback failed",
      description: "An error occurred while processing the Twitch callback. Please sign in again.",
    },
    token_exchange_failed: {
      title: "Token exchange failed",
      description: "Could not obtain an access token. Please try signing in again.",
    },
    unknown: {
      title: "Unknown error",
      description: "An unknown authentication error occurred. Please try again.",
    },
  };
  const messages = isEn ? errorMessagesEn : errorMessages;
  // unknown 為兩份對照表都有的固定 key；型別上仍可能是 undefined，
  // 以字面量後備避免 ! 斷言（no-non-null-assertion 規則）。
  const error = messages[reason] ??
    messages.unknown ?? { title: "未知錯誤", description: "發生了未知的認證錯誤，請重新嘗試。" };
  // 補撤銷未完成時 redirectToLogin 回 false，要提示不可按了沒反應（同首頁）
  const [loginBlocked, setLoginBlocked] = useState(false);
  const handleRetry = async () => {
    if (!(await redirectToLogin())) {
      setLoginBlocked(true);
    }
  };

  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-6 px-4">
      <div className="text-center">
        <h1 className="text-3xl font-bold text-red-600 dark:text-red-400 mb-4">{error.title}</h1>
        <p className="text-gray-700 dark:text-gray-300 mb-8 max-w-md">{error.description}</p>
        <div className="flex gap-4 justify-center">
          {/* 用一般 <a>：為單一出路連結載入 next/link 執行期（未壓縮約 8KB）不划算 */}
          <a
            href="/"
            className="px-6 py-3 rounded-lg bg-purple-600 hover:bg-purple-700 text-white transition-colors"
          >
            {isEn ? "Back to home" : "返回首頁"}
          </a>
          <button
            onClick={() => void handleRetry()}
            className="px-6 py-3 rounded-lg border border-purple-600 text-purple-600 hover:bg-purple-50 dark:border-purple-300 dark:text-purple-300 dark:hover:bg-white/10 transition-colors"
          >
            {isEn ? "Sign in again" : "重新登入"}
          </button>
        </div>
        {loginBlocked && (
          <p className="text-sm text-red-700 dark:text-red-300 text-center mt-4">
            {isEn
              ? "Sign-out cleanup is not finished yet. Please try again in a moment."
              : "登出清理尚未完成，請稍後再試一次。"}
          </p>
        )}
      </div>
    </main>
  );
}

export default function AuthErrorPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen flex items-center justify-center">
          <p className="text-purple-700 dark:text-purple-300">載入中...</p>
        </main>
      }
    >
      <AuthErrorContent />
    </Suspense>
  );
}
