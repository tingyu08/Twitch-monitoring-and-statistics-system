"use client";

import { useEffect, useMemo } from "react";

import type { FollowedChannel } from "@/lib/api/viewer";
import {
  filterAndSortChannels,
  getCurrentPageChannels,
  selectSocketRoomChannelIds,
} from "./viewerDashboard.helpers";

// 每頁顯示的頻道數量
const CHANNELS_PER_PAGE = 24;

// ACT：自 page.tsx 抽出（頁面函式行數上限），篩選/分頁/socket
// 房間 key 的 memo 與依賴不變。
export function useViewerChannelPaging(
  channelList: FollowedChannel[],
  searchQuery: string,
  currentPage: number,
  setCurrentPage: (page: number) => void
) {
  const filteredChannels = useMemo(() => {
    return filterAndSortChannels(channelList, searchQuery);
  }, [channelList, searchQuery]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, setCurrentPage]);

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

  return { filteredChannels, totalPages, effectivePage, currentPageChannels, socketRoomKey };
}
