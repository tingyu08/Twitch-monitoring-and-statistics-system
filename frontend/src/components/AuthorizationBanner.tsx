"use client";

import { startLoginRedirect, type LoginRedirectMode } from "@/lib/api/auth";

interface AuthorizationBannerProps {
  title: string;
  description: string;
  buttonLabel: string;
  loginMode: LoginRedirectMode;
}

/**
 * 儀表板上方的 Twitch 授權提示：不擋內容，說明缺什麼並帶去授權。
 * 實況主頁與觀眾頁共用版面，何時顯示、寫什麼由各頁的橫幅決定。
 */
export function AuthorizationBanner({
  title,
  description,
  buttonLabel,
  loginMode,
}: AuthorizationBannerProps) {
  return (
    <div
      role="alert"
      className="mb-6 flex flex-col gap-3 rounded border border-amber-400 bg-amber-50 p-4 dark:border-amber-600 dark:bg-amber-950 sm:flex-row sm:items-center sm:justify-between"
    >
      <div>
        <p className="font-bold text-amber-900 dark:text-amber-200">{title}</p>
        <p className="text-sm text-amber-800 dark:text-amber-300">{description}</p>
      </div>
      <button
        type="button"
        onClick={() => void startLoginRedirect(loginMode)}
        className="shrink-0 rounded bg-amber-600 px-4 py-2 text-white"
      >
        {buttonLabel}
      </button>
    </div>
  );
}
