"use client";

import { useEffect, useState } from "react";

// ACN/ACT：首載失敗後輪詢重抓，無資料時 react-query 回到
// pending 且 error 清空（fetchState：data===undefined 才清），
// 畫面會錯誤→spinner→錯誤反覆翻頁，整頁 alert 每輪重播。記住
// 同一 scope 的整頁錯誤，重抓期間保留錯誤畫面與文字，取得
// 資料才清除。scope 為 null（未登入/無頻道）不記錄並清除：
// authUnknown 期間的舊錯誤不可在登入恢復、重抓進行中時播報
// （AuthContext 先 invalidateQueries 清 error 才 setUser）。
// channel 頁 scope=channelId、viewer 清單 scope=twitchUserId。
export function useRetainedQueryError(
  error: Error | null,
  hasData: boolean,
  scope: string | null | undefined
): Error | null {
  const normalizedScope = scope ?? null;
  const [retained, setRetained] = useState<{ scope: string; error: Error } | null>(null);
  useEffect(() => {
    if (hasData || !normalizedScope) {
      setRetained(null);
    } else if (error) {
      setRetained({ scope: normalizedScope, error });
    }
  }, [error, hasData, normalizedScope]);
  return error ?? (retained && retained.scope === normalizedScope ? retained.error : null);
}
