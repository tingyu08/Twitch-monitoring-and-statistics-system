"use client";

import { useId } from "react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { Loader2, Search } from "lucide-react";
import type { GameSearchResult } from "@/lib/api/streamer";

type Game = GameSearchResult;

interface GameCategoryFieldProps {
  selectedGame: Game | null;
  gameQuery: string;
  gameResults: Game[];
  searchingGames: boolean;
  gameSearchFailed: boolean;
  isGameUnselected: boolean;
  onGameQueryChange: (value: string) => void;
  onSelectGame: (game: Game) => void;
  onClearSelectedGame: () => void;
  onCancelSearch: () => void;
}

/** 遊戲分類欄位（自 StreamSettingsEditor 拆出，畫面不變）。 */
export function GameCategoryField({
  selectedGame,
  gameQuery,
  gameResults,
  searchingGames,
  gameSearchFailed,
  isGameUnselected,
  onGameQueryChange,
  onSelectGame,
  onClearSelectedGame,
  onCancelSearch,
}: GameCategoryFieldProps) {
  const t = useTranslations("streamer.settingsEditor");
  const inputId = useId();
  const setGameQuery = onGameQueryChange;
  const setSelectedGame = (game: Game | null) => {
    if (game) onSelectGame(game);
    else onClearSelectedGame();
  };
  return (
    <div
      className="relative"
      onKeyDown={(e) => {
        // 搜尋結果展開時 Esc 只取消搜尋（收結果、還原打字前的分類），
        // 不連帶關閉整個編輯器
        if (e.key === "Escape" && gameResults.length > 0 && !selectedGame) {
          e.stopPropagation();
          onCancelSearch();
        }
      }}
    >
      <label htmlFor={inputId} className="block text-sm font-medium text-gray-300 mb-2">
        {t("gameCategory")}
      </label>
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
        <input
          id={inputId}
          type="text"
          value={selectedGame ? selectedGame.name : gameQuery}
          onChange={(e) => {
            setGameQuery(e.target.value);
            if (selectedGame) setSelectedGame(null);
          }}
          placeholder={t("gameCategoryPlaceholder")}
          maxLength={100}
          className="w-full pl-10 pr-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                     text-white placeholder-gray-400 focus:border-purple-500 focus:ring-1
                     focus:ring-purple-500 transition-colors"
        />
        {searchingGames && (
          <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-5 h-5 text-purple-400 animate-spin" />
        )}
      </div>

      {isGameUnselected && (
        <p role="alert" className="mt-1 text-sm text-red-400">
          {t("selectGameRequired")}
        </p>
      )}
      {gameSearchFailed && !selectedGame && (
        // 硬編 role="alert" 播報，與上方驗證訊息一致、不納
        // alert 槽位（modal 內、開啟情境即脈絡，見 alertSlot
        // 刻意排除；sibling 本就不在槽位內，納槽位也擋不住
        // 雙播，兩訊息內容與出現時間不同屬各自新資訊，不要改
        // 成互斥，否則失敗後每打一字驗證訊息重掛重播）。已知
        // 代價：故障期間每次停頓逾 debounce 都再播，300ms 內
        // 打字又刪回原 query 會重播舊失敗而無新搜尋。
        <p role="alert" className="mt-1 text-sm text-red-400">
          {t("gameSearchFailed")}
        </p>
      )}

      {/* Game search results */}
      {gameResults.length > 0 && !selectedGame && (
        <div className="absolute z-10 w-full mt-1 bg-gray-800 border border-gray-600 rounded-lg shadow-lg max-h-60 overflow-y-auto">
          {gameResults.map((game) => (
            <button
              key={game.id}
              onClick={() => {
                setSelectedGame(game);
                setGameQuery("");
              }}
              className="w-full flex items-center gap-3 p-3 hover:bg-gray-700 transition-colors text-left"
            >
              {game.boxArtUrl && (
                <Image
                  src={game.boxArtUrl}
                  alt={game.name}
                  width={32}
                  height={40}
                  className="w-8 h-10 rounded"
                />
              )}
              <span className="text-white">{game.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
