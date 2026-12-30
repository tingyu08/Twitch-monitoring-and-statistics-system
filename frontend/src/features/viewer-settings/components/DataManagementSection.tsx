"use client";

import { useLocale, useTranslations } from "next-intl";
import { parseDateOrNull } from "@/lib/utils/format-date";
import { LoadErrorNotice } from "./LoadErrorNotice";
import { PENDING_DELETION_MESSAGE_ID } from "./PendingDeletionBanner";
import type { DeletionStatus } from "../types";

interface DataManagementSectionProps {
  exportStatus: {
    isExporting: boolean;
    jobId?: string;
    downloadReady?: boolean;
    reusedUntil?: string | null;
  };
  isDownloading: boolean;
  onExport: () => void;
  onDownload: () => void;
  onLogout: () => void;
  deletionStatus: DeletionStatus | null;
  deletionStatusError: boolean;
  onRetryLoad: () => void;
  retryingLoad: boolean;
  /** 刪除/撤銷送出中（對話框關閉到 refresh 完成之間防重開）。 */
  deletionActionInFlight?: boolean;
  onRequestDelete: () => void;
}

/**
 * 沿用既有匯出檔的說明，與下載鈕同時存在。頁首橫幅 3 秒後清除，
 * 只靠橫幅的話，使用者按下載時已看不到這份檔案不含新資料。
 */
function ReusedExportNote({ until }: { until: string | null | undefined }) {
  const t = useTranslations();
  const locale = useLocale();
  const date = parseDateOrNull(until);
  if (!date) return null;
  return (
    <p className="text-sm theme-text-secondary mt-1">
      {t("settings.dataManagement.exportReusedNote", {
        time: date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
      })}
    </p>
  );
}

export function DataManagementSection({
  exportStatus,
  isDownloading,
  onExport,
  onDownload,
  onLogout,
  deletionStatus,
  deletionStatusError,
  onRetryLoad,
  retryingLoad,
  deletionActionInFlight = false,
  onRequestDelete,
}: DataManagementSectionProps) {
  const t = useTranslations();
  const handleExport = onExport;
  const handleDownload = onDownload;
  const logout = onLogout;
  const setShowDeleteModal = (_show: boolean) => onRequestDelete();
  return (
    <section className="bg-purple-100/30 dark:bg-gray-700/30 backdrop-blur-sm rounded-2xl border border-purple-200 dark:border-white/10 p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-primary">
        {t("settings.dataManagement.title")}
      </h2>

      <div className="space-y-6">
        {/* Export Data */}
        <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-white/50 dark:bg-white/5 rounded-xl border border-purple-100 dark:border-white/5 gap-4">
          <div>
            <p className="font-medium theme-text-primary">{t("settings.dataManagement.export")}</p>
            <p className="text-sm theme-text-muted">{t("settings.dataManagement.exportDesc")}</p>
            <ReusedExportNote until={exportStatus.reusedUntil} />
          </div>
          <button
            // busy 用 aria-disabled 而非原生 disabled
            // （比照 TimeRangeSelector）——被聚焦的鈕變 disabled 會掉焦點到
            // body 且無還原，aria-disabled 保留焦點與 tab 位置，按鈕
            // 名稱變「正在準備匯出.../正在下載...」也多一條播報管道；
            // onClick guard 擋觸發（hook ref 防重入為第二層）。
            aria-disabled={exportStatus.isExporting || isDownloading || undefined}
            onClick={() => {
              if (exportStatus.isExporting || isDownloading) return;
              if (exportStatus.downloadReady) handleDownload();
              else handleExport();
            }}
            // 擋 Enter repeat——guard/hook ref 只擋 busy 期間，
            // 長按 Enter 完成後 repeat 會自動觸發下一步（匯出完成
            // 直接下載、下載完成重複下載、失敗/410 清狀態後重送匯出）。
            onKeyDown={(e) => {
              if (e.repeat && e.key === "Enter") e.preventDefault();
            }}
            className={`flex-shrink-0 px-6 py-2 rounded-lg font-medium transition-colors ${
              exportStatus.isExporting || isDownloading
                ? "bg-gray-400 dark:bg-gray-600 cursor-not-allowed"
                : exportStatus.downloadReady
                  ? "bg-green-700 hover:bg-green-800 text-white"
                  : "bg-blue-600 hover:bg-blue-700 text-white"
            }`}
          >
            {exportStatus.isExporting
              ? t("settings.dataManagement.exporting")
              : isDownloading
                ? t("settings.dataManagement.downloading")
                : exportStatus.downloadReady
                  ? `📥 ${t("settings.dataManagement.download")}`
                  : `📤 ${t("settings.dataManagement.exportButton")}`}
          </button>
        </div>

        {/* Logout */}
        <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-white/50 dark:bg-white/5 rounded-xl border border-purple-100 dark:border-white/5 gap-4">
          <div>
            <p className="font-medium theme-text-primary">{t("common.logout")}</p>
            <p className="text-sm theme-text-muted">{t("settings.dataManagement.logoutDesc")}</p>
          </div>
          <button
            type="button"
            onClick={logout}
            className="flex-shrink-0 px-6 py-2 border border-purple-300 dark:border-gray-500 text-purple-700 dark:text-gray-300 rounded-lg hover:bg-purple-50 dark:hover:bg-white/5 transition-colors"
          >
            {t("common.logout")}
          </button>
        </div>

        {/* Delete Account (Red Zone) */}
        <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-red-50 dark:bg-red-500/10 rounded-xl border border-red-200 dark:border-red-500/20 gap-4">
          <div>
            <p className="font-medium text-red-700 dark:text-red-200">
              {t("settings.dataManagement.delete")}
            </p>
            <p className="text-sm text-red-700 dark:text-red-200">
              {t("settings.dataManagement.deleteDesc")}
            </p>
            {deletionStatusError && (
              <LoadErrorNotice
                message={t("settings.dataManagement.deletionStatusLoadError")}
                onRetry={onRetryLoad}
                retrying={retryingLoad}
                className="text-sm mt-1"
              />
            )}
          </div>
          {/* 刪除狀態未載入成功前原生停用（可能已有待處理請求）；
              pending/送出中改 aria-disabled+guard——刪除成功後
              焦點由 DialogPanel 還給本鈕，refresh 設 pending 若原生
              disabled 會再掉焦點；送出中（對話框已關、refresh 未完）
              也擋重開對話框重複確認。pending 時 describedby 指向
              橫幅說明解釋為何不能按。 */}
          <button
            onClick={() => {
              if (deletionStatus?.hasPendingDeletion || deletionActionInFlight) return;
              setShowDeleteModal(true);
            }}
            onKeyDown={(e) => {
              if (e.repeat && e.key === "Enter") e.preventDefault();
            }}
            disabled={!deletionStatus}
            aria-disabled={
              deletionStatus?.hasPendingDeletion || deletionActionInFlight || undefined
            }
            aria-describedby={
              deletionStatus?.hasPendingDeletion ? PENDING_DELETION_MESSAGE_ID : undefined
            }
            className={`flex-shrink-0 px-6 py-2 rounded-lg font-medium transition-colors ${
              !deletionStatus || deletionStatus.hasPendingDeletion || deletionActionInFlight
                ? "bg-gray-400 dark:bg-gray-600 cursor-not-allowed"
                : "bg-red-600 hover:bg-red-700 text-white"
            }`}
          >
            🗑️ {t("settings.dataManagement.deleteButton")}
          </button>
        </div>
      </div>
    </section>
  );
}
