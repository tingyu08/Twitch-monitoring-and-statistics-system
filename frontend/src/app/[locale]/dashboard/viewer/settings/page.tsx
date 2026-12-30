"use client";

// 狀態機/抓取/畫面拆至
// features/viewer-settings 的 hooks 與子元件，本頁只組裝，行為不變。
import { useEffect, useRef, useState } from "react";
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
import { GaConsentSection } from "@/features/viewer-settings/components/GaConsentSection";
import { DataSummarySection } from "@/features/viewer-settings/components/DataSummarySection";
import { DataManagementSection } from "@/features/viewer-settings/components/DataManagementSection";
import { DeleteAccountModal } from "@/features/viewer-settings/components/DeleteAccountModal";
import { SettingsMessageBanner } from "@/features/viewer-settings/components/SettingsMessageBanner";
import type { SettingsMessage } from "@/features/viewer-settings/types";

export default function ViewerSettingsPage() {
  const t = useTranslations();
  const router = useRouter();
  const { user, loading, authUnknown, logout } = useAuthSession();
  // 狀態訊息改走 settings.dataManagement.* 翻譯，en 語系不再顯示中文。
  // 原始 setMessage 直接傳給各 hook，清除計時留在各操作原位。
  const [message, setMessage] = useState<SettingsMessage | null>(null);
  // 待處理刪除橫幅卸載且焦點在橫幅內時的焦點去向（h1 常駐有名稱）。
  const headingRef = useRef<HTMLHeadingElement>(null);

  const privacyData = usePrivacyData(user, loading);
  const privacy = usePrivacySettings(privacyData.source, setMessage);
  const deletion = useDeletionStatus(privacyData.source, setMessage);
  const exportJob = useExportJob(setMessage);

  // 各區塊多半同時失敗，按任一處重試就補抓全部失敗的項目，不必逐區按。
  // 已載入的項目不可跟著重抓：整批要等最慢的一項，期間切換的開關與還沒
  // 送出的同意草稿會被較早讀到的舊值蓋掉。
  const [retryingLoad, setRetryingLoad] = useState(false);
  const handleRetryLoad = async () => {
    setRetryingLoad(true);
    try {
      await Promise.all([
        privacy.retryConsentLoad(),
        privacy.retryPauseLoad(),
        deletion.retryDeletionLoad(),
        privacyData.retrySummaryLoad(),
      ]);
    } finally {
      setRetryingLoad(false);
    }
  };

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
  // 刪除失敗訊息在對話框開著時只進對話框（頁面橫幅在
  // aria-modal 外 inert）；對話框關閉後同一則改走頁面橫幅。
  const dialogMessage =
    deletion.showDeleteModal && message?.scope === "deleteDialog" ? message : null;
  const pageMessage = dialogMessage ? null : message;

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
          <h1 ref={headingRef} tabIndex={-1} className="text-lg font-semibold theme-text-gradient">
            {t("settings.title")}
          </h1>
          <div className="w-24" />
        </div>
      </header>

      <div className="max-w-4xl mx-auto px-4 py-8">
        {/* 常駐雙 live region（SettingsMessageBanner），
            放在 space-y 外避免空 region 撐出間距 */}
        <SettingsMessageBanner message={pageMessage} className="mb-6" />
        <div className="space-y-6">
          <PendingDeletionBanner
            deletionStatus={deletion.deletionStatus}
            deletionActionInFlight={deletion.deletionActionInFlight}
            onCancelDeletion={deletion.handleCancelDeletion}
            fallbackFocusRef={headingRef}
          />

          <ProfileSection viewerUser={viewerUser} />

          <PauseCollectionSection
            pauseCollection={privacy.pauseCollection}
            pauseSaving={privacy.pauseSaving}
            pauseLoaded={privacy.pauseLoaded}
            pauseLoadError={privacy.pauseLoadError}
            onRetryLoad={handleRetryLoad}
            retryingLoad={retryingLoad}
            onToggle={privacy.handlePauseToggle}
          />

          <PrivacyCategoriesSection
            settings={privacy.settings}
            isSaving={privacy.isSaving}
            consentLoaded={privacy.consentLoaded}
            consentLoadError={privacy.consentLoadError}
            onRetryLoad={handleRetryLoad}
            retryingLoad={retryingLoad}
            hasConsent={privacy.hasConsent}
            confirmingConsent={privacy.confirmingConsent}
            onConfirmConsent={privacy.handleConfirmConsent}
            onToggle={privacy.handleToggle}
          />

          <GaConsentSection />

          <DataSummarySection
            dataSummary={privacyData.dataSummary}
            privacyLoading={privacyData.isLoading}
          />

          <DataManagementSection
            exportStatus={exportJob.exportStatus}
            isDownloading={exportJob.isDownloading}
            onExport={exportJob.handleExport}
            onDownload={exportJob.handleDownload}
            onLogout={logout}
            deletionStatus={deletion.deletionStatus}
            deletionStatusError={deletion.deletionStatusError}
            onRetryLoad={handleRetryLoad}
            retryingLoad={retryingLoad}
            deletionActionInFlight={deletion.deletionActionInFlight}
            onRequestDelete={() => deletion.setShowDeleteModal(true)}
          />

          {/* 隱私政策連結 */}
          <div className="text-center text-sm">
            <a
              href="/privacy-policy"
              className="text-purple-700 hover:text-purple-800 dark:text-purple-300 dark:hover:text-purple-200 underline"
            >
              {t("settings.privacyPolicy")}
            </a>
          </div>
        </div>
      </div>

      <DeleteAccountModal
        showDeleteModal={deletion.showDeleteModal}
        deletionActionInFlight={deletion.deletionActionInFlight}
        onClose={() => deletion.setShowDeleteModal(false)}
        onConfirmDelete={deletion.handleDeleteAccount}
        message={dialogMessage}
      />
    </main>
  );
}
