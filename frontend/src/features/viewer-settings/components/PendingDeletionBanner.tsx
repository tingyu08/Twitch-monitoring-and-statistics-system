"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import { useTranslations } from "next-intl";
import type { DeletionStatus } from "../types";

/** DataManagement 刪除鈕 pending 時 aria-describedby 指向此說明。 */
export const PENDING_DELETION_MESSAGE_ID = "pending-deletion-message";

interface PendingDeletionBannerProps {
  deletionStatus: DeletionStatus | null;
  deletionActionInFlight: boolean;
  onCancelDeletion: () => void;
  /**
   * 橫幅內容卸載（撤銷成功／refresh 後已無 pending）且焦點原本
   * 在橫幅內時，焦點移往此元素（頁面 h1，常駐且有名稱；不移往刪除鈕，
   * 長按 Enter repeat 會誤開刪除對話框）。必須是穩定 ref（useRef），
   * inline 新物件會讓 layout effect cleanup 在每次 rerender 誤搶焦點。
   */
  fallbackFocusRef?: RefObject<HTMLElement | null> | undefined;
}

export function PendingDeletionBanner({
  deletionStatus,
  deletionActionInFlight,
  onCancelDeletion,
  fallbackFocusRef,
}: PendingDeletionBannerProps) {
  if (!deletionStatus?.hasPendingDeletion) return null;
  return (
    <PendingDeletionBannerContent
      remainingDays={deletionStatus.remainingDays}
      deletionActionInFlight={deletionActionInFlight}
      onCancelDeletion={onCancelDeletion}
      fallbackFocusRef={fallbackFocusRef}
    />
  );
}

function PendingDeletionBannerContent({
  remainingDays,
  deletionActionInFlight,
  onCancelDeletion,
  fallbackFocusRef,
}: {
  remainingDays?: number | undefined;
  deletionActionInFlight: boolean;
  onCancelDeletion: () => void;
  fallbackFocusRef?: RefObject<HTMLElement | null> | undefined;
}) {
  const t = useTranslations();
  const contentRef = useRef<HTMLDivElement>(null);

  // 卸載當下判斷焦點是否在橫幅內（layout effect cleanup 在 DOM
  // 移除前跑；一般 effect 太晚）。焦點已移走（使用者點了別處）不搶。
  useLayoutEffect(() => {
    const el = contentRef.current;
    const fallback = fallbackFocusRef?.current;
    return () => {
      if (el?.contains(document.activeElement)) {
        fallback?.focus({ preventScroll: true });
      }
    };
  }, [fallbackFocusRef]);

  return (
    // 刪除待處理提示（改走 settings.pendingDeletion.* 翻譯）
    // 舊 bg-yellow-900/50+text-yellow-200 淺色約 2.2/1.9:1、
    // 取消鈕白字疊 yellow-600 約 2.9:1；淺色改 yellow-50/800、
    // 鈕 yellow-700（兩主題，約 4.9:1），深色底/字不變
    <div
      ref={contentRef}
      className="p-4 bg-yellow-50 dark:bg-yellow-900/50 border border-yellow-300 dark:border-yellow-500 rounded-lg"
    >
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-semibold text-yellow-800 dark:text-yellow-200">
            ⚠️ {t("settings.pendingDeletion.title")}
          </h3>
          <p
            id={PENDING_DELETION_MESSAGE_ID}
            className="text-yellow-800 dark:text-yellow-200/80 text-sm mt-1"
          >
            {t("settings.pendingDeletion.message", {
              days: remainingDays ?? "-",
            })}
          </p>
        </div>
        <button
          // 送出中 aria-disabled+guard 保焦點（原生 disabled 掉
          // 焦點、失敗重啟用也不回）；長按 Enter repeat 擋 keydown，
          // 否則完成後 repeat 會再觸發。hook 共用 ref 為第二層。
          aria-disabled={deletionActionInFlight || undefined}
          onClick={() => {
            if (deletionActionInFlight) return;
            onCancelDeletion();
          }}
          onKeyDown={(e) => {
            if (e.repeat && e.key === "Enter") e.preventDefault();
          }}
          className={`px-4 py-2 bg-yellow-700 rounded-lg text-white transition-colors ${
            deletionActionInFlight ? "opacity-50 cursor-not-allowed" : "hover:bg-yellow-800"
          }`}
        >
          {t("settings.pendingDeletion.cancelButton")}
        </button>
      </div>
    </div>
  );
}
