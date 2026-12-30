"use client";

import { useTranslations } from "next-intl";

const ERROR_TEXT = "text-red-700 dark:text-red-200";

interface LoadErrorNoticeProps {
  message: string;
  /** 頁面共用同一個重試：按任一處都會補抓所有載入失敗的區塊。 */
  onRetry: () => void;
  retrying: boolean;
  /** 外層的字級與間距，依所在區塊調整。 */
  className: string;
}

/** 設定區塊載入失敗的說明與重試。沒有重試的話，開關與刪除鈕會一直停用到重新整理。 */
export function LoadErrorNotice({ message, onRetry, retrying, className }: LoadErrorNoticeProps) {
  const t = useTranslations("common");
  return (
    <div className={className}>
      {/* 再次失敗時文字相同，重掛節點才會重新播報；重試中不帶 role，
          否則一按重試就先播一次舊錯誤 */}
      <p
        key={retrying ? "retrying" : "failed"}
        role={retrying ? undefined : "alert"}
        className={ERROR_TEXT}
      >
        {message}
      </p>
      <button
        type="button"
        // 重試中用 aria-disabled 而非 disabled，後者會讓焦點掉到 body
        aria-disabled={retrying || undefined}
        onClick={() => {
          if (!retrying) onRetry();
        }}
        className={`mt-1 font-medium underline ${ERROR_TEXT} ${
          retrying ? "opacity-50 cursor-not-allowed" : ""
        }`}
      >
        {retrying ? t("loading") : t("retry")}
      </button>
    </div>
  );
}
