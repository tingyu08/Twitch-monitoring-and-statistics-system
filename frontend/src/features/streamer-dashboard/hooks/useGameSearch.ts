"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { searchStreamGames } from "@/lib/api/streamer";

/** 遊戲分類搜尋（VX 自 StreamSettingsEditor 拆出，debounce/查詢語意不變）。 */
export function useGameSearch(gameQuery: string, isOpen: boolean) {
  // 遊戲搜尋：300ms debounce 後以 query key 抓取，舊回應不會蓋掉
  // 新結果（key 不同）；刪到 <2 字停用查詢、清單清空。
  const [debouncedGameQuery, setDebouncedGameQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedGameQuery(gameQuery), 300);
    return () => clearTimeout(timer);
  }, [gameQuery]);

  const gameSearchQuery = useQuery({
    queryKey: ["streamer", "games", "search", debouncedGameQuery] as const,
    queryFn: ({ signal }) => searchStreamGames(debouncedGameQuery, signal),
    enabled: isOpen && debouncedGameQuery.length >= 2,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const gameResults =
    debouncedGameQuery.length >= 2 && debouncedGameQuery === gameQuery
      ? (gameSearchQuery.data ?? [])
      : [];
  const searchingGames = gameSearchQuery.isFetching && debouncedGameQuery === gameQuery;
  // 上游失敗顯示搜尋失敗並清舊結果，不偽裝成查無結果
  const gameSearchFailed =
    gameSearchQuery.isError && debouncedGameQuery === gameQuery && debouncedGameQuery.length >= 2;

  return { gameResults, searchingGames, gameSearchFailed };
}
