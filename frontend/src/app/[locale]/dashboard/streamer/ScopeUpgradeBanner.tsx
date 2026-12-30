"use client";

import { useTranslations } from "next-intl";

import { startLoginRedirect } from "@/lib/api/auth";
import { missingStreamerScopes } from "@/lib/auth/twitch-scopes";

/**
 * 實況主授權升級提示：登入 scope 已拆分，預設觀眾登入沒有收益/
 * 設定權限。缺 streamer scope 時顯示不擋內容的橫幅，引導以
 * mode=streamer 重新授權（不清 cookie，取消授權原 session 還在）。
 * 空陣列是後端表示沒有可用的 token，要說授權已失效，不可說成只有
 * 觀眾權限。grantedScopes 未知（null/undefined）不提示，避免誤報。
 */
export function ScopeUpgradeBanner({
  grantedScopes,
}: {
  grantedScopes: readonly string[] | null | undefined;
}) {
  const t = useTranslations("streamer");
  if (!missingStreamerScopes(grantedScopes)) return null;
  const tokenLost = grantedScopes?.length === 0;
  return (
    <div
      role="alert"
      className="mb-6 flex flex-col gap-3 rounded border border-amber-400 bg-amber-50 p-4 dark:border-amber-600 dark:bg-amber-950 sm:flex-row sm:items-center sm:justify-between"
    >
      <div>
        <p className="font-bold text-amber-900 dark:text-amber-200">
          {t(tokenLost ? "reauthorizeTitle" : "scopeUpgradeTitle")}
        </p>
        <p className="text-sm text-amber-800 dark:text-amber-300">
          {t(tokenLost ? "reauthorizeDescription" : "scopeUpgradeDescription")}
        </p>
      </div>
      <button
        type="button"
        onClick={() => void startLoginRedirect("streamer")}
        className="shrink-0 rounded bg-amber-600 px-4 py-2 text-white"
      >
        {t(tokenLost ? "reauthorizeButton" : "scopeUpgradeButton")}
      </button>
    </div>
  );
}
