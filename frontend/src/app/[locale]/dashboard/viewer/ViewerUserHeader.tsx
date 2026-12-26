import React from "react";
import Image from "next/image";
import type { ViewerInfo } from "@/lib/api/auth";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，JSX 與文案不變。
export function ViewerUserHeader({
  t,
  viewerUser,
  onOpenSettings,
  onLogout,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  viewerUser: ViewerInfo | null;
  onOpenSettings: () => void;
  onLogout: () => void;
}) {
  return (
    <section className="mb-6 sm:mb-8 md:mb-10 theme-header-card p-4 sm:p-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 sm:gap-6">
        <div className="flex items-center gap-3 sm:gap-5">
          {viewerUser?.avatarUrl && (
            <Image
              src={viewerUser.avatarUrl}
              alt={viewerUser.displayName}
              width={80}
              height={80}
              className="w-14 h-14 sm:w-16 sm:h-16 md:w-20 md:h-20 rounded-full border-2 sm:border-4 border-purple-500/50 object-cover ring-2 sm:ring-4 ring-purple-500/20"
            />
          )}
          <div>
            <h1 className="text-xl sm:text-2xl md:text-3xl theme-text-gradient">
              {t("viewer.welcome", {
                name:
                  viewerUser?.displayName || t("viewer.welcomeGuest").replace("Welcome back, ", ""),
              })}
            </h1>
            <p className="text-sm sm:text-base theme-text-secondary mt-0.5 sm:mt-1">
              {t("viewer.subtitle")}
            </p>
          </div>
        </div>
        {/* 桌面版按鈕 - 在移動端隱藏，使用 Header 選單 */}
        <div className="hidden md:flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenSettings}
            className="px-4 py-2 rounded-lg bg-white/50 hover:bg-white/80 dark:bg-white/10 dark:hover:bg-white/20 text-sm theme-text-secondary dark:hover:text-white transition-colors border border-purple-200 dark:border-white/10 flex items-center gap-2"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
              />
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
            {t("nav.settings")}
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="px-4 py-2 rounded-lg bg-red-100 dark:bg-red-500/20 hover:bg-red-200 dark:hover:bg-red-500/30 text-sm text-red-700 hover:text-red-800 dark:text-red-200 transition-colors border border-red-200 dark:border-red-500/20"
          >
            {t("common.logout")}
          </button>
        </div>
      </div>
    </section>
  );
}
