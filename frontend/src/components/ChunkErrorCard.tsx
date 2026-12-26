"use client";

// 懶載入 chunk / render 失敗時的局部錯誤卡：標題 + 重新整理按鈕。
// 重試只能整頁 reload（React.lazy 快取 rejected 狀態，remount 只會
// 再 throw 同一個錯誤），按鈕文案用 error.retry（「重新整理」），
// 標示要誠實，不用「重試」。title 未傳時用通用 error.title；圖表
// 等有專屬文案者由呼叫端傳入。文案全用既有 key，不新增。
import { useTranslations } from "next-intl";

import { reloadPage } from "@/lib/reload-page";
import { claimAlertSlot } from "@/lib/alertSlot";

/**
 * className 須與該處 dynamic loading fallback 同尺寸，失敗時不跳動。
 * announce=false 用於 dialog 內：DialogPanel 的 ariaLabel 已是同一句
 * 文案、焦點移入時會讀到，再 alert 是重複播報。
 */
export function ChunkErrorCard({
  title,
  className = "",
  announce = true,
}: {
  title?: string;
  className?: string;
  announce?: boolean;
}) {
  const t = useTranslations();
  return (
    <div
      ref={announce ? claimAlertSlot : undefined}
      className={`flex flex-col items-center justify-center gap-3 px-4 text-center ${className}`}
    >
      <p className="flex items-center gap-2 text-base font-medium text-red-700 dark:text-red-200">
        <span aria-hidden="true">⚠️</span>
        {title ?? t("error.title")}
      </p>
      <button
        type="button"
        onClick={reloadPage}
        className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm transition-colors"
      >
        {t("error.retry")}
      </button>
    </div>
  );
}
