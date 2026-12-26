"use client";

import { useState } from "react";

import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { useRetainedQueryError } from "@/hooks/useRetainedQueryError";
import type { FollowedChannel } from "@/lib/api/viewer";

// ACT：viewer 清單錯誤狀態（自 page.tsx 抽出，頁面函式行數上限）。
// 無資料時輪詢 refetch 清 error 回 pending，整頁 spinner 與
// banner 每輪互換、alert 重播；保留同一使用者錯誤到取得資料
// 為止（見 useRetainedQueryError，登入恢復不播舊錯誤）。
export function useViewerChannelsError(
  queryError: Error | null,
  channelsData: FollowedChannel[] | undefined,
  scope: string | undefined,
  refetchChannels: () => Promise<{ isError: boolean }>
) {
  const apiErrorMessage = useApiErrorMessage();
  const retainedQueryError = useRetainedQueryError(queryError, channelsData !== undefined, scope);
  const [announceKey, setAnnounceKey] = useState(0);
  const [retrying, setRetrying] = useState(false);

  // 手動重試再失敗 banner 節點常駐不重播，await refetch 結果後
  // 遞增 announceKey 使 banner 重掛重播（輪詢失敗無此路徑不
  // 重播）；retrying 給按鈕回饋，retained 後畫面不翻 spinner、
  // 無回饋會像沒反應。aria-disabled 不失焦（見
  // ChannelEmptyState），重入由 retrying 擋。
  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    const result = await refetchChannels();
    setRetrying(false);
    if (result.isError) setAnnounceKey((n) => n + 1);
  };

  return {
    // VV（ERR-4）：依 code/status 在地化，不直接顯示英文 message
    error: retainedQueryError ? apiErrorMessage(retainedQueryError) : null,
    announceKey,
    retrying,
    handleRetry,
  };
}
