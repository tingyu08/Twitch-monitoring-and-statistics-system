"use client";

import Image from "next/image";

import type { StreamerInfo } from "@/lib/api/auth";

// 第 6 輪審查 AAL：自 streamer/page.tsx 抽出，JSX 與文案不變。
export function StreamerProfileHeader({
  t,
  user,
  onLogout,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  user: StreamerInfo | null;
  onLogout: () => void;
}) {
  return (
    <section
      className="mb-6 sm:mb-8 md:mb-10 theme-header-card p-4 sm:p-6"
      data-testid="dashboard-header"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 sm:gap-6">
        <div className="flex items-center gap-3 sm:gap-5">
          {user?.avatarUrl && (
            <Image
              src={user.avatarUrl}
              alt="Profile"
              width={80}
              height={80}
              className="w-14 h-14 sm:w-16 sm:h-16 md:w-20 md:h-20 rounded-full border-2 sm:border-4 border-purple-500/50 object-cover ring-2 sm:ring-4 ring-purple-500/20"
              data-testid="user-avatar"
            />
          )}
          <div>
            <h1
              className="text-xl sm:text-2xl md:text-3xl theme-text-gradient"
              data-testid="dashboard-title"
            >
              {t("title")}
            </h1>
            <p
              className="text-sm sm:text-base theme-text-secondary mt-0.5 sm:mt-1"
              data-testid="user-greeting"
            >
              {t("welcome", { name: user?.displayName || "Streamer" })}
            </p>
          </div>
        </div>

        <div className="hidden md:flex items-center gap-3">
          <button
            type="button"
            onClick={onLogout}
            className="px-4 py-2 rounded-lg bg-red-100 dark:bg-red-500/20 hover:bg-red-200 dark:hover:bg-red-500/30 text-sm text-red-700 hover:text-red-800 dark:text-red-200 transition-colors border border-red-200 dark:border-red-500/20"
            data-testid="logout-button"
          >
            {t("logout")}
          </button>
        </div>
      </div>
    </section>
  );
}
