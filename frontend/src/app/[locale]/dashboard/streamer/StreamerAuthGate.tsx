"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";

import { useAuthSession } from "@/features/auth/AuthContext";

import { useStreamerAuthGate } from "./useStreamerAuthGate";

// 第 6 輪審查 ACQ（ACL 殘餘）：revenue/videos 原本完全不讀 auth，
// authUnknown 期間就用當下 cookie 抓資料（可能是前一位使用者），
// videos 資料存 useState、ACL 的 invalidate 清不到，延遲解析成
// 另一人也續顯舊清單；未登入/viewer 直接進頁也照抓、sync/export
// 照按。改比照 streamer 主頁 gate：auth 確認是 streamer 前內容
// 元件不掛載（不抓、不顯示、按鈕不存在），通過後才掛載；gate
// 轉錯誤時內容卸載，元件 state 一併清掉。代價是直接開頁/重整時
// 抓取延後到 getMe 解析（站內導覽 auth 已解析、只多一幀）。
// authUnknown 顯示重試文案（比照首頁/viewer/settings/footprint），
// 不用無字 spinner 掛到後端恢復。className 供寫死深底的 revenue
// 頁讓 gate 畫面同底色（ACD 的 dark 一併傳入）。
export function StreamerAuthGate({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  const t = useTranslations("streamer");
  const tCommon = useTranslations("common");
  const { authUnknown } = useAuthSession();
  const { user, loading, error } = useStreamerAuthGate(t);

  if (error) {
    return (
      <main className={`min-h-screen flex flex-col items-center justify-center p-4 ${className}`}>
        <p className="text-red-700 dark:text-red-400 mb-4 text-xl">{t("dashboardLoadFailed")}</p>
        <p className="text-purple-700 dark:text-purple-300 mb-4">{error}</p>
        <p className="text-gray-500 dark:text-gray-400 text-sm">{t("dashboardReturningHome")}</p>
      </main>
    );
  }

  if (loading || !user) {
    return (
      <main className={`min-h-screen flex items-center justify-center ${className}`}>
        {authUnknown ? (
          <div className="animate-pulse theme-text-secondary">{tCommon("authUnknownRetry")}</div>
        ) : (
          <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-400"></div>
        )}
      </main>
    );
  }

  return <>{children}</>;
}
