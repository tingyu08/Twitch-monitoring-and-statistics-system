"use client";

import { useTranslations } from "next-intl";
import type { DeletionStatus } from "../types";

interface DataManagementSectionProps {
  exportStatus: { isExporting: boolean; jobId?: string; downloadReady?: boolean };
  isDownloading: boolean;
  onExport: () => void;
  onDownload: () => void;
  onLogout: () => void;
  deletionStatus: DeletionStatus | null;
  deletionStatusError: boolean;
  onRequestDelete: () => void;
}

export function DataManagementSection({
  exportStatus,
  isDownloading,
  onExport,
  onDownload,
  onLogout,
  deletionStatus,
  deletionStatusError,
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
          </div>
          <button
            onClick={exportStatus.downloadReady ? handleDownload : handleExport}
            disabled={exportStatus.isExporting || isDownloading}
            className={`flex-shrink-0 px-6 py-2 rounded-lg font-medium transition-colors ${
              exportStatus.isExporting || isDownloading
                ? "bg-gray-400 dark:bg-gray-600 cursor-not-allowed"
                : exportStatus.downloadReady
                  ? "bg-green-600 hover:bg-green-700 text-white"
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
              <p role="alert" className="text-sm text-red-700 dark:text-red-200 mt-1">
                {t("settings.dataManagement.deletionStatusLoadError")}
              </p>
            )}
          </div>
          {/* 刪除狀態未載入成功前停用（可能已有待處理請求） */}
          <button
            onClick={() => setShowDeleteModal(true)}
            disabled={!deletionStatus || deletionStatus.hasPendingDeletion}
            className={`flex-shrink-0 px-6 py-2 rounded-lg font-medium transition-colors ${
              !deletionStatus || deletionStatus.hasPendingDeletion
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
