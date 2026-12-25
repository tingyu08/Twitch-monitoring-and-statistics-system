"use client";

import { useTranslations } from "next-intl";

// 第 6 輪審查 AAQ：自 videos/page.tsx 逐字抽出（函式行數降至基準 150
// 以下、移出凍結上限表）。page 依 activeTab 傳入對應 tab 的頁碼與
// callback，兩 tab 分頁狀態仍各自獨立。
export function VideosPagination({
  page,
  totalPages,
  onPrevious,
  onNext,
}: {
  page: number;
  totalPages: number;
  onPrevious: () => void;
  onNext: () => void;
}) {
  const tv = useTranslations("streamer.pages.videos");

  return (
    <div className="mt-12 flex justify-center items-center gap-4">
      <button
        disabled={page <= 1}
        onClick={onPrevious}
        className="px-4 py-2 bg-white dark:bg-white/5 border border-gray-200 dark:border-gray-800 theme-text-primary rounded-lg disabled:opacity-50 hover:bg-gray-50 dark:hover:bg-white/10 transition shadow-sm"
      >
        {tv("previous")}
      </button>
      <span className="text-sm font-medium theme-text-secondary">{tv("page", { page })}</span>
      <button
        disabled={page >= totalPages}
        onClick={onNext}
        className="px-4 py-2 bg-white dark:bg-white/5 border border-gray-200 dark:border-gray-800 theme-text-primary rounded-lg disabled:opacity-50 hover:bg-gray-50 dark:hover:bg-white/10 transition shadow-sm"
      >
        {tv("next")}
      </button>
    </div>
  );
}
