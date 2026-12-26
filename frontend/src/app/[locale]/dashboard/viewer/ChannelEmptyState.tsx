import React from "react";

import { claimAlertSlot } from "@/lib/alertSlot";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，JSX 與文案不變。
export function ChannelEmptyState({
  t,
  error,
  searchQuery,
  onRetry,
  retrying = false,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  error: string | null;
  searchQuery: string;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <div className="text-center py-20 bg-white/40 dark:bg-white/5 backdrop-blur-sm rounded-2xl border border-purple-300 dark:border-white/10 border-dashed">
      <p className="text-purple-800/80 dark:text-purple-200 mb-4 text-lg">
        {error && !searchQuery
          ? t("viewer.loadFailed")
          : searchQuery
            ? t("viewer.noChannels")
            : t("viewer.noFollowedChannels")}
      </p>
      {error && !searchQuery ? (
        // ACT：重試中 aria-disabled + 載入文字給回饋，不用
        // disabled 以免焦點掉到 body；重入由呼叫端擋。
        <button
          type="button"
          onClick={onRetry}
          aria-disabled={retrying}
          className="px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-700 hover:to-pink-700 transition-all font-medium shadow-lg shadow-purple-900/30"
        >
          {retrying ? t("common.loading") : t("viewer.retry")}
        </button>
      ) : (
        !searchQuery && (
          <a
            href="https://www.twitch.tv/directory"
            target="_blank"
            rel="noreferrer"
            className="inline-block px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-700 hover:to-pink-700 transition-all font-medium shadow-lg shadow-purple-900/30"
          >
            {t("viewer.exploreStreamers")}
          </a>
        )
      )}
    </div>
  );
}

// ACT：清單錯誤 banner。一般 claim 播報；僅無資料時 claim——
// 有資料時 socket flushMutations 的 setQueryData 會清 error，
// banner 卸載後下一輪失敗重掛、每輪重播，故有資料時維持視覺
// 不播報（polite 播報列殘餘）。announceKey 供手動重試再失敗
// 重掛重播（見 useViewerChannelsError）。
export function ChannelErrorBanner({
  error,
  announceKey,
  claim,
}: {
  error: string;
  announceKey: number;
  claim: boolean;
}) {
  return (
    <div
      key={announceKey}
      ref={claim ? claimAlertSlot : undefined}
      className="mb-6 p-4 bg-red-50 dark:bg-red-500/20 border border-red-300 dark:border-red-500/30 text-red-800 dark:text-red-300 rounded-xl backdrop-blur-sm"
    >
      {error}
    </div>
  );
}
