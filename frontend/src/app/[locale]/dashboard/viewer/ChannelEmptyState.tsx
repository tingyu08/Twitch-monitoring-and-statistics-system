import React from "react";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，JSX 與文案不變。
export function ChannelEmptyState({
  t,
  error,
  searchQuery,
  onRetry,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  error: string | null;
  searchQuery: string;
  onRetry: () => void;
}) {
  return (
    <div className="text-center py-20 bg-white/40 dark:bg-white/5 backdrop-blur-sm rounded-2xl border border-purple-300 dark:border-white/10 border-dashed">
      <p className="text-purple-800/80 dark:text-purple-300/70 mb-4 text-lg">
        {error && !searchQuery
          ? t("viewer.loadFailed")
          : searchQuery
            ? t("viewer.noChannels")
            : t("viewer.noFollowedChannels")}
      </p>
      {error && !searchQuery ? (
        <button
          type="button"
          onClick={onRetry}
          className="px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-500 hover:to-pink-500 transition-all font-medium shadow-lg shadow-purple-900/30"
        >
          {t("viewer.retry")}
        </button>
      ) : (
        !searchQuery && (
          <a
            href="https://www.twitch.tv/directory"
            target="_blank"
            rel="noreferrer"
            className="inline-block px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-500 hover:to-pink-500 transition-all font-medium shadow-lg shadow-purple-900/30"
          >
            {t("viewer.exploreStreamers")}
          </a>
        )
      )}
    </div>
  );
}
