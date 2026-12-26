"use client";

// 第 6 輪審查 VX（QUA-8）：狀態機/抓取/畫面拆至
// features/viewer-settings 的 hooks 與子元件，本頁只組裝，行為不變。
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useAuthSession } from "@/features/auth/AuthContext";
import { isViewer } from "@/lib/api/auth";
import { usePrivacyData } from "@/features/viewer-settings/hooks/usePrivacyData";
import { usePrivacySettings } from "@/features/viewer-settings/hooks/usePrivacySettings";
import { useDeletionStatus } from "@/features/viewer-settings/hooks/useDeletionStatus";
import { useExportJob } from "@/features/viewer-settings/hooks/useExportJob";
import { PendingDeletionBanner } from "@/features/viewer-settings/components/PendingDeletionBanner";
import { ProfileSection } from "@/features/viewer-settings/components/ProfileSection";
import { PauseCollectionSection } from "@/features/viewer-settings/components/PauseCollectionSection";
import { PrivacyCategoriesSection } from "@/features/viewer-settings/components/PrivacyCategoriesSection";
import { DataSummarySection } from "@/features/viewer-settings/components/DataSummarySection";
import { DataManagementSection } from "@/features/viewer-settings/components/DataManagementSection";
import { DeleteAccountModal } from "@/features/viewer-settings/components/DeleteAccountModal";
import type { SettingsMessage } from "@/features/viewer-settings/types";

export default function ViewerSettingsPage() {
  const t = useTranslations();
  const router = useRouter();
  const { user, loading, authUnknown, logout } = useAuthSession();
  // 狀態訊息改走 settings.dataManagement.* 翻譯，en 語系不再顯示中文。
  // 原始 setMessage 直接傳給各 hook，清除計時留在各操作原位。
  const [message, setMessage] = useState<SettingsMessage | null>(null);

  const { source, dataSummary, isLoading: privacyLoading } = usePrivacyData(user, loading);
  const privacy = usePrivacySettings(source, setMessage);
  const deletion = useDeletionStatus(source, setMessage);
  const exportJob = useExportJob(setMessage);

  useEffect(() => {
    if (!loading && !user && !authUnknown) {
      router.replace("/");
    }
  }, [loading, user, authUnknown, router]);

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-pulse theme-text-secondary">{t("common.loading")}</div>
      </main>
    );
  }

  if (!user) {
    return authUnknown ? (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-pulse theme-text-secondary">{t("common.authUnknownRetry")}</div>
      </main>
    ) : null;
  }

  const viewerUser = isViewer(user) ? user : null;

  return (
    <main className="theme-main-bg theme-text-primary">
      {/* Header */}
      <header className="border-b border-purple-300 dark:border-white/10 backdrop-blur-md bg-white/70 dark:bg-black/20 sticky top-0 z-40">
        <div className="max-w-4xl mx-auto px-4 py-4 flex items-center justify-between">
          <button
            type="button"
            onClick={() => router.push("/dashboard/viewer")}
            className="text-purple-600 dark:text-purple-300 hover:text-purple-800 dark:hover:text-white transition-colors flex items-center gap-2"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 19l-7-7 7-7"
              />
            </svg>
            {t("settings.backToDashboard")}
          </button>
          <h1 className="text-lg font-semibold theme-text-gradient">{t("settings.title")}</h1>
          <div className="w-24" />
        </div>
      </header>

      <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">
        {/* Message Alert */}
        {message && (
          <div
            // ACP：key 依 type 翻轉強制新節點——success 橫幅（匯出中/
            // 下載中）被 error 取代時若沿用同一節點只改 role/aria-live/
            // 文字，alert 播報不可靠；同 type 文字變更沿用節點才是
            // live region 的可靠播報路徑。日後改常駐容器須移除此 key。
            key={message.type}
            role={message.type === "success" ? "status" : "alert"}
            aria-live={message.type === "success" ? "polite" : "assertive"}
            className={`p-4 rounded-xl backdrop-blur-sm border ${
              message.type === "success"
                ? "bg-green-50 text-green-800 border-green-300 dark:bg-green-500/20 dark:text-green-300 dark:border-green-500/30"
                : "bg-red-50 text-red-800 border-red-300 dark:bg-red-500/20 dark:text-red-300 dark:border-red-500/30"
            }`}
          >
            {message.text}
          </div>
        )}

        <PendingDeletionBanner
          deletionStatus={deletion.deletionStatus}
          deletionActionInFlight={deletion.deletionActionInFlight}
          onCancelDeletion={deletion.handleCancelDeletion}
        />

        <ProfileSection viewerUser={viewerUser} />

        <PauseCollectionSection
          pauseCollection={privacy.pauseCollection}
          pauseSaving={privacy.pauseSaving}
          pauseLoaded={privacy.pauseLoaded}
          pauseLoadError={privacy.pauseLoadError}
          onToggle={privacy.handlePauseToggle}
        />

        <PrivacyCategoriesSection
          settings={privacy.settings}
          isSaving={privacy.isSaving}
          consentLoaded={privacy.consentLoaded}
          consentLoadError={privacy.consentLoadError}
          onToggle={privacy.handleToggle}
        />

        <DataSummarySection dataSummary={dataSummary} privacyLoading={privacyLoading} />

        <DataManagementSection
          exportStatus={exportJob.exportStatus}
          isDownloading={exportJob.isDownloading}
          onExport={exportJob.handleExport}
          onDownload={exportJob.handleDownload}
          onLogout={logout}
          deletionStatus={deletion.deletionStatus}
          deletionStatusError={deletion.deletionStatusError}
          onRequestDelete={() => deletion.setShowDeleteModal(true)}
        />

        {/* 隱私政策連結 */}
        <div className="text-center text-sm">
          <a
            href="/privacy-policy"
            className="text-purple-700 hover:text-purple-800 dark:text-purple-400 dark:hover:text-purple-300 underline"
          >
            {t("settings.privacyPolicy")}
          </a>
        </div>
      </div>

      <DeleteAccountModal
        showDeleteModal={deletion.showDeleteModal}
        deletionActionInFlight={deletion.deletionActionInFlight}
        onClose={() => deletion.setShowDeleteModal(false)}
        onConfirmDelete={deletion.handleDeleteAccount}
      />
    </main>
  );
}
