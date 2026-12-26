"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useAuthSession } from "@/features/auth/AuthContext";
import { isViewer } from "@/lib/api/auth";
import { useSocket } from "@/lib/socket";
import { DashboardHeader } from "@/components";
import { useChannels } from "@/hooks/useViewer";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { useQueryClient } from "@tanstack/react-query";
import { ViewerChannelCard } from "./ViewerChannelCard";
import { ViewerUserHeader } from "./ViewerUserHeader";
import { ChannelSearchHeader } from "./ChannelSearchHeader";
import { ChannelEmptyState } from "./ChannelEmptyState";
import { ChannelPagination } from "./ChannelPagination";
import { useChannelSocketEvents } from "./useChannelSocketEvents";
import { useListenChannelsNotification } from "./useListenChannelsNotification";
import { useSocketRoomMembership } from "./useSocketRoomMembership";
import {
  filterAndSortChannels,
  getCurrentPageChannels,
  selectSocketRoomChannelIds,
} from "./viewerDashboard.helpers";

// 每頁顯示的頻道數量
const CHANNELS_PER_PAGE = 24;

// 第 6 輪審查 ZV：原 454 行頁面函式拆分——socket 事件/監聽通知/房間
// 成員資格抽成同目錄 hooks，使用者 header/搜尋列/空狀態/分頁抽成子元件。
// hooks 呼叫順序與原 effect 順序相同，且都在早退判斷之前。
export default function ViewerDashboardPage() {
  const t = useTranslations();
  const router = useRouter();
  const { user, loading: authLoading, authUnknown, logout } = useAuthSession();
  const queryClient = useQueryClient();

  const { socket, connected: socketConnected, joinChannel, leaveChannel } = useSocket();

  // P1 優化：使用 React Query 管理頻道資料，自動處理快取和去重
  // WB（PERF-1）：socket 連線時清單輪詢放寬 60 秒，斷線維持 20 秒
  const {
    data: channels = [],
    isLoading: loading,
    error: queryError,
    refetch: refetchChannels,
  } = useChannels({ socketConnected });

  const [searchQuery, setSearchQuery] = useState("");
  const [currentPage, setCurrentPage] = useState(1);

  const apiErrorMessage = useApiErrorMessage();
  // VV（ERR-4）：原直接顯示英文 message，改依 code/status 在地化
  const error = queryError ? apiErrorMessage(queryError) : null;
  const channelList = useMemo(() => {
    return Array.isArray(channels) ? channels : [];
  }, [channels]);

  // 第 6 輪審查 CW：移除 syncSessionCache。整份追蹤清單寫 sessionStorage 從未被讀取，
  // 卻每 600ms stringify 上千筆造成卡頓；資料來源只留 React Query 快取。

  // 重定向未登入使用者
  useEffect(() => {
    if (!authLoading && !user && !authUnknown) {
      router.push("/");
    }
  }, [authLoading, user, authUnknown, router]);

  useChannelSocketEvents(socket, socketConnected, queryClient);

  useEffect(() => {
    if (socketConnected) {
      void refetchChannels();
    }
  }, [socketConnected, refetchChannels]);

  // P1 優化：React Query 自動處理輪詢，不需要手動設置 interval
  // 只需要在頁面可見時定期重新驗證資料
  useEffect(() => {
    if (!user) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        // React Query 會自動檢查 staleTime，避免過度請求
        void refetchChannels();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [user, refetchChannels]);

  const filteredChannels = useMemo(() => {
    return filterAndSortChannels(channelList, searchQuery);
  }, [channelList, searchQuery]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery]);

  // 計算分頁
  const totalPages = Math.ceil(filteredChannels.length / CHANNELS_PER_PAGE);
  const effectivePage = Math.min(currentPage, Math.max(1, totalPages)); // TJ：清單縮短不越界
  const currentPageChannels = useMemo(
    () => getCurrentPageChannels(filteredChannels, effectivePage, CHANNELS_PER_PAGE),
    [filteredChannels, effectivePage]
  );

  // 第 6 輪審查 CQ：只訂閱當頁 + 目前開台頻道（合計 <= 50）。用排序後的 key
  // 讓清單內容不變時（例如只有觀眾數更新）不重跑 diff。
  // 第 6 輪審查 CV：餘額由其餘追蹤頻道補滿至 50（見 selectSocketRoomChannelIds）。
  const socketRoomKey = useMemo(
    () => selectSocketRoomChannelIds(currentPageChannels, channelList).sort().join(","),
    [currentPageChannels, channelList]
  );

  useListenChannelsNotification(channelList);
  useSocketRoomMembership(socketRoomKey, joinChannel, leaveChannel);

  const handleChannelClick = useCallback(
    (channelId: string) => {
      router.push(`/dashboard/viewer/${channelId}`);
    },
    [router]
  );

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
    // 滾動到頂部
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // ACL：authUnknown 分支必須在 query loading 之前。無資料時輪詢
  // refetch 會讓 isLoading 再翻 true，舊順序下重試文案與整頁
  // spinner 每輪互換閃爍。只提前 authUnknown，不提前整個 !user
  //（初載/401 仍走下方 spinner/null）。
  if (!user && authUnknown) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-pulse theme-text-secondary">{t("common.authUnknownRetry")}</div>
      </main>
    );
  }

  if (authLoading || loading) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-400"></div>
      </main>
    );
  }

  if (!user) {
    return null;
  }

  const viewerUser = isViewer(user) ? user : null;

  return (
    <div className="min-h-screen">
      {/* ZZ：外層改 div、內容區改 main，使 DashboardHeader 成 banner 地標 */}
      {/* 使用新的響應式 Header */}
      <DashboardHeader variant="viewer" />

      <main className="max-w-7xl mx-auto px-4 py-4 sm:py-6 md:py-8">
        <ViewerUserHeader
          t={t}
          viewerUser={viewerUser}
          onOpenSettings={() => router.push("/dashboard/viewer/settings")}
          onLogout={logout}
        />

        <ChannelSearchHeader
          t={t}
          filteredCount={filteredChannels.length}
          totalPages={totalPages}
          effectivePage={effectivePage}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
        />

        {error && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-500/20 border border-red-300 dark:border-red-500/30 text-red-800 dark:text-red-300 rounded-xl backdrop-blur-sm">
            {error}
          </div>
        )}

        {/* 頻道列表 */}
        {filteredChannels.length === 0 ? (
          <ChannelEmptyState
            t={t}
            error={error}
            searchQuery={searchQuery}
            onRetry={() => void refetchChannels()}
          />
        ) : (
          <>
            <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
              {currentPageChannels.map((channel) => (
                <ViewerChannelCard
                  key={channel.id}
                  channel={channel}
                  t={t}
                  onOpen={handleChannelClick}
                />
              ))}
            </div>

            <ChannelPagination
              t={t}
              totalPages={totalPages}
              effectivePage={effectivePage}
              onPageChange={handlePageChange}
            />
          </>
        )}
      </main>
    </div>
  );
}
