"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { useRetainedQueryError } from "@/hooks/useRetainedQueryError";
import type { FollowedChannel } from "@/lib/api/viewer";

// ACT/ADC：viewer 清單錯誤與等待狀態（自 page.tsx 抽出，頁面
// 函式行數上限）。
//
// 無資料：輪詢 refetch 清 error 回 pending，整頁 spinner 與
// banner 每輪互換、alert 重播；保留同一使用者錯誤到取得資料
// 為止（見 useRetainedQueryError，登入恢復不播舊錯誤）。
//
// 有資料背景失敗（ADC）：socket flushMutations 的 setQueryData
// 會清 error，banner 卸載、下一輪失敗重掛，若 claim 每輪重播。
// 改以 failureReason 判定：手動 setQueryData 不重設
// fetchFailureReason，fetch 成功才清（fetch 開始先清、失敗
// error action 再寫回）。notice 存 {scope, error}、render 組字
// （存字串會隨語系過期、t identity 每 render 變動易迴圈）。
// 只在 fetchStatus idle 時更新：fetching 期間維持（首試失敗
// retry 未完不播、輪詢同因再失敗文字不變不重播），paused
// （離線或分頁隱藏的 retry 等待）也維持——以 isFetching
// true→false 判成功會在 paused 誤清、恢復再失敗重播。idle 且
// failureReason 為 null 即 fetch 成功、清除，下一輪新失敗再
// 播；原因改變（500→429）文字變更播一次。scope 變更先清舊
// notice，登入恢復 invalidate 進行中不播舊錯誤，fetch 結束
// 才依新結果設定。比照 ACN revenue 續顯＋role=status，但
// viewer 有自動輪詢，不照抄 revenue 重抓期間清空文字。
//
// 首載等待（ADC）：離線首載 fetchStatus paused、isLoading
// false、無 error 無資料，原落入「未追蹤」空狀態誤導。
// paused latch：paused 設 true，fetching 維持（連線恢復不翻
// 整頁 spinner、不卸載搜尋框丟焦點），idle 清除。paused 不只
// 離線（retry 等待分頁隱藏亦然），文案中性不斷言離線；不比照
// useChartData 把 paused 當載入中 spinner，viewer 首載需明確
// 等待提示與播報。
//
// 有資料離線（ADK）：輪詢嘗試直接 paused 不失敗（error 與
// failureReason 皆 null），舊清單含 LIVE 標示冒充最新且無
// 提示。同一 latch 依 hasData 分流：無資料 loadWaiting、有
// 資料 refreshWaiting（可能不是最新），同進 status 容器紫
// banner。activeNotice 存在時抑制 stale：refreshFailed 已含
// 「可能不是最新」，並存會因 status aria-atomic 整區重播；
// 代價是 data=[] 已有 notice 又離線按重試時按鈕載入中無另行
// 說明（notice 本身仍在）。首試失敗 retry paused（failureReason
// 已寫、notice 未定案）先顯 stale，idle 失敗定案 notice 接手。
// 正常輪詢 fetching 未曾 paused 不顯；paused 後慢速 fetching
// 維持到 idle（httpClient 逾時＋一次重試封頂）。不訂閱
// onlineManager 即時提示：最多早一個輪詢週期（離線後 socket
// 斷線使輪詢以 20 秒重算，見 WB）、不涵蓋隱藏分頁 retry
// paused、多一個狀態來源；不以 socketConnected 提示：上線時
// 輪詢 20 秒仍新鮮，且 socket 401 永久停重連會變常駐誤報。
// data=[] 時 stale 與空狀態並存（真實舊資料，不抑制）。
export function useViewerChannelsError(
  queryError: Error | null,
  channelsData: FollowedChannel[] | undefined,
  scope: string | undefined,
  fetchStatus: "fetching" | "paused" | "idle",
  failureReason: Error | null,
  refetchChannels: () => Promise<{ isError: boolean; error?: Error | null }>
) {
  const t = useTranslations();
  const apiErrorMessage = useApiErrorMessage();
  const hasData = channelsData !== undefined;
  const retainedQueryError = useRetainedQueryError(queryError, hasData, scope);
  const [notice, setNotice] = useState<{ scope: string; error: Error } | null>(null);
  const [pausedLatch, setPausedLatch] = useState(false);
  const [announceKey, setAnnounceKey] = useState(0);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    // ADK：paused 設、fetching 維持、idle 清（首載等待與有
    // 資料 stale 共用，render 依 hasData 分流）
    setPausedLatch((prev) => fetchStatus === "paused" || (fetchStatus === "fetching" && prev));
    setNotice((prev) => {
      if (!hasData || !scope) return prev ? null : prev;
      // scope 變更（換帳號登入）：先清舊 notice；同 commit 已
      // idle 的 failureReason 是舊 scope 的，不設定。fetch
      // 進行中清掉後，結束 idle 時 prev 為 null 才依新結果設。
      if (prev && prev.scope !== scope) return null;
      if (fetchStatus !== "idle") return prev;
      if (!failureReason) return prev ? null : prev;
      if (prev?.error === failureReason) return prev;
      return { scope, error: failureReason };
    });
  }, [hasData, scope, fetchStatus, failureReason]);

  // 手動重試再失敗 banner 節點常駐不重播，await refetch 結果後
  // 遞增 announceKey 使 banner 重掛重播（輪詢失敗無此路徑不
  // 重播）；有資料時同批更新 notice error，避免先播舊原因再
  // 播新原因。不先清 notice：離線時 refetch promise 長時間
  // pending，先清會讓提示消失只剩按鈕載入中。retrying 給按鈕
  // 回饋，retained 後畫面不翻 spinner、無回饋會像沒反應。
  // aria-disabled 不失焦（見 ChannelEmptyState），重入由
  // retrying 擋。
  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    const result = await refetchChannels();
    setRetrying(false);
    if (result.isError) {
      if (hasData && scope && result.error) {
        setNotice({ scope, error: result.error });
      }
      setAnnounceKey((n) => n + 1);
    }
  };

  const activeNotice = notice && notice.scope === scope ? notice : null;
  // ADK：首個 commit latch 未設，先以 fetchStatus 直接判斷免閃
  // 空狀態；idle 永遠不 blocked，latch 由 effect 清除（漏清會在
  // 下一輪正常 fetching 誤顯，測試鎖 paused→idle→fetching）
  const blocked = fetchStatus === "paused" || (fetchStatus === "fetching" && pausedLatch);
  const waiting = !hasData && blocked;
  const stale = hasData && !activeNotice && blocked;

  return {
    // VV（ERR-4）：依 code/status 在地化，不直接顯示英文 message。
    // 有資料時 socket 清 error 後仍以 notice 供空狀態判斷，
    // data=[] 不翻回「未追蹤」、重試鈕不消失。
    error: retainedQueryError
      ? apiErrorMessage(retainedQueryError)
      : activeNotice
        ? apiErrorMessage(activeNotice.error)
        : null,
    noticeMessage: activeNotice
      ? t("viewer.refreshFailed", { reason: apiErrorMessage(activeNotice.error) })
      : null,
    waiting,
    waitingMessage: waiting ? t("viewer.loadWaiting") : stale ? t("viewer.refreshWaiting") : null,
    announceKey,
    retrying,
    handleRetry,
  };
}
