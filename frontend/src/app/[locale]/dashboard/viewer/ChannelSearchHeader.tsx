import React from "react";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，JSX 與文案不變。
export function ChannelSearchHeader({
  t,
  filteredCount,
  totalPages,
  effectivePage,
  searchQuery,
  onSearchChange,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  // ADC：無資料（首載等待/失敗）傳 null 隱藏計數，0 個頻道誤導
  filteredCount: number | null;
  totalPages: number;
  effectivePage: number;
  searchQuery: string;
  onSearchChange: (value: string) => void;
}) {
  return (
    <div className="mb-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div className="flex items-center gap-3">
        <h2 className="text-xl font-semibold theme-text-gradient">
          {t("viewer.followedChannels")}
        </h2>
        {filteredCount !== null && (
          <span className="text-sm text-purple-700 dark:text-purple-300">
            ({t("viewer.channelCount", { count: filteredCount })}
            {totalPages > 1
              ? ` · ${t("viewer.pageInfo", {
                  current: effectivePage,
                  total: totalPages,
                })}`
              : ""}
            )
          </span>
        )}
      </div>
      <div className="relative">
        <input
          id="channel-search-input"
          name="searchQuery"
          type="text"
          aria-label={t("viewer.searchPlaceholder")}
          placeholder={t("viewer.searchPlaceholder")}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          className="w-full sm:w-64 px-4 py-2 bg-white/50 dark:bg-white/10 border border-purple-200 dark:border-white/10 rounded-xl theme-text-primary placeholder-purple-600 dark:placeholder-purple-300 focus:outline-none focus:ring-2 focus:ring-purple-500 focus:border-transparent transition-all backdrop-blur-sm"
        />
        <svg
          aria-hidden="true"
          className="absolute right-3 top-2.5 h-5 w-5 text-purple-600 dark:text-purple-300"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
          />
        </svg>
      </div>
    </div>
  );
}
