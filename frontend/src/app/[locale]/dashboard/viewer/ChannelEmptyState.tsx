import React, { useEffect, useState } from "react";

import { useAuthSession } from "@/features/auth/AuthContext";
import { claimAlertSlot } from "@/lib/alertSlot";
import type { UserInfo } from "@/lib/api/auth";
import { missingViewerScopes } from "@/lib/auth/twitch-scopes";

// 同意後最久約 90 秒清單才會出現（後端摘要刷新預設合併 30 秒，加清單
// 輪詢最長 60 秒），另加向 Twitch 抓清單與寫入的時間，取 3 分鐘。
const FOLLOW_SYNC_WINDOW_MS = 3 * 60 * 1000;

// 後端沒有回報同步進度，只能由同意時間推估。重新整理後改用伺服器時間，
// 瀏覽器時鐘慢時會算出過長的剩餘時間，所以單次等待以時間窗為上限。
function useFollowSyncing(consentedAt: string | null | undefined): boolean {
  const [now, setNow] = useState(() => Date.now());
  const syncingUntil = consentedAt ? Date.parse(consentedAt) + FOLLOW_SYNC_WINDOW_MS : 0;
  const syncing = now < syncingUntil;
  useEffect(() => {
    if (!syncing) return;
    const remaining = Math.min(syncingUntil - Date.now(), FOLLOW_SYNC_WINDOW_MS);
    const timer = setTimeout(() => setNow(syncingUntil), remaining);
    return () => clearTimeout(timer);
  }, [syncing, syncingUntil]);
  return syncing;
}

// 清單為空的原因，回傳值即 viewer 底下的文案鍵。consentedAt 為 null 表示
// 尚未有效同意，追蹤清單不會同步，不可說成沒有追蹤；缺欄位屬未知，不當成
// 未同意。Twitch 授權失效也不會同步，剛同意時也不可說成同步中。
function emptyReason(
  error: string | null,
  searchQuery: string,
  user: UserInfo | null,
  followSyncing: boolean
) {
  if (searchQuery) return "noChannels";
  if (error) return "loadFailed";
  if (user?.consentedAt === null) return "consentRequired";
  if (missingViewerScopes(user?.grantedScopes)) return "followReauthRequired";
  return followSyncing ? "followSyncing" : "noFollowedChannels";
}

// 只有下一步明確的原因才附按鈕：同步中只需等待，授權失效由頁面上方的
// 橫幅帶去重新授權。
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
  const { user } = useAuthSession();
  const followSyncing = useFollowSyncing(user?.consentedAt);
  const reason = emptyReason(error, searchQuery, user, followSyncing);
  return (
    <div className="text-center py-20 bg-white/40 dark:bg-white/5 backdrop-blur-sm rounded-2xl border border-purple-300 dark:border-white/10 border-dashed">
      <p className="text-purple-800/80 dark:text-purple-200 mb-4 text-lg">
        {t(`viewer.${reason}`)}
      </p>
      {reason === "loadFailed" && (
        // 重試中 aria-disabled + 載入文字給回饋，不用
        // disabled 以免焦點掉到 body；重入由呼叫端擋。
        <button
          type="button"
          onClick={onRetry}
          aria-disabled={retrying}
          className="px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-700 hover:to-pink-700 transition-all font-medium shadow-lg shadow-purple-900/30"
        >
          {retrying ? t("common.loading") : t("viewer.retry")}
        </button>
      )}
      {reason === "consentRequired" && (
        // 用一般 <a>：只有尚未同意時才出現，改用 next/link 會讓每次開
        // 觀眾首頁都多載它的執行期（未壓縮約 8KB）。
        <a
          href="/dashboard/viewer/settings?mode=privacy"
          className="inline-block px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-700 hover:to-pink-700 transition-all font-medium shadow-lg shadow-purple-900/30"
        >
          {t("viewer.reviewConsent")}
        </a>
      )}
      {reason === "noFollowedChannels" && (
        <a
          href="https://www.twitch.tv/directory"
          target="_blank"
          rel="noreferrer"
          className="inline-block px-6 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-xl hover:from-purple-700 hover:to-pink-700 transition-all font-medium shadow-lg shadow-purple-900/30"
        >
          {t("viewer.exploreStreamers")}
        </a>
      )}
    </div>
  );
}

// 無資料清單錯誤 banner，一般 claim 播報。
// announceKey 供手動重試再失敗重掛重播（見
// useViewerChannelsError）。有資料背景失敗不走此 banner，
// 見 ChannelStatusRegion。
export function ChannelErrorBanner({ error, announceKey }: { error: string; announceKey: number }) {
  return (
    <div
      key={announceKey}
      ref={claimAlertSlot}
      className="mb-6 p-4 bg-red-50 dark:bg-red-500/20 border border-red-300 dark:border-red-500/30 text-red-800 dark:text-red-300 rounded-xl backdrop-blur-sm"
    >
      {error}
    </div>
  );
}

// 常駐 role=status 容器，文字後填才播報可靠
// （比照 RevenueRefreshNotice；不做 sr-only 鏡像，文字只有一份，
// 見 SettingsMessageBanner）。noticeMessage 為有資料背景
// 失敗的可見 banner（failureReason 保留，socket 清 error 不
// 卸載、不每輪重播；announceKey 供手動重試再失敗重掛重播）。
// waitingMessage 為 paused 提示（無資料首載 loadWaiting、
// 有資料離線 refreshWaiting；與 notice 互斥，notice 存在時
// stale 抑制不雙播；retained error＋paused 時與 alert banner
// 並存，說明重試為何卡住）。
export function ChannelStatusRegion({
  noticeMessage,
  waitingMessage,
  announceKey,
}: {
  noticeMessage: string | null;
  waitingMessage: string | null;
  announceKey: number;
}) {
  return (
    <div role="status">
      {noticeMessage && (
        <div
          key={announceKey}
          className="mb-6 p-4 bg-red-50 dark:bg-red-500/20 border border-red-300 dark:border-red-500/30 text-red-800 dark:text-red-300 rounded-xl backdrop-blur-sm"
        >
          {noticeMessage}
        </div>
      )}
      {waitingMessage && (
        <div className="mb-6 p-4 bg-purple-50 dark:bg-purple-500/10 border border-purple-300 dark:border-purple-500/30 text-purple-800 dark:text-purple-200 rounded-xl backdrop-blur-sm">
          {waitingMessage}
        </div>
      )}
    </div>
  );
}
