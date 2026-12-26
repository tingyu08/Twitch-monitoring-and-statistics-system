"use client";

import { useState } from "react";

import type { ViewerTrendPoint } from "@/lib/api/viewer";

// 自 [channelId]/page.tsx 抽出。對話框狀態必須由頁面在
// 早退（spinner/錯誤）前呼叫本 hook 持有：auth 背景重抓閃 spinner 或換
// 範圍退回時整棵子樹會卸載，狀態若住在子元件內，對話框會默默關掉。
export function useStreamDialogs() {
  const [selectedStream, setSelectedStream] = useState<ViewerTrendPoint | null>(null);
  const [isHourlyModalOpen, setIsHourlyModalOpen] = useState(false);
  const [daySessionsList, setDaySessionsList] = useState<ViewerTrendPoint[]>([]);
  const [daySessionsDate, setDaySessionsDate] = useState<string | null>(null);
  const [isDaySessionsOpen, setIsDaySessionsOpen] = useState(false);

  const handleDayClick = (sessions: ViewerTrendPoint[], date: string) => {
    const onlySession = sessions.length === 1 ? sessions[0] : undefined;
    if (onlySession) {
      // 當天只有一場直播，直接開啟小時分析
      setSelectedStream(onlySession);
      setIsHourlyModalOpen(true);
    } else {
      // 當天有多場直播，顯示列表讓使用者選擇
      setDaySessionsList(sessions);
      setDaySessionsDate(date);
      setIsDaySessionsOpen(true);
    }
  };

  const handleSelectSession = (session: ViewerTrendPoint) => {
    setIsDaySessionsOpen(false);
    setSelectedStream(session);
    setIsHourlyModalOpen(true);
  };

  return {
    selectedStream,
    isHourlyModalOpen,
    setIsHourlyModalOpen,
    daySessionsList,
    daySessionsDate,
    isDaySessionsOpen,
    setIsDaySessionsOpen,
    handleDayClick,
    handleSelectSession,
  };
}

export type StreamDialogs = ReturnType<typeof useStreamDialogs>;
