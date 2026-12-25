"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useTranslations, useLocale } from "next-intl";
import { useAuthSession } from "@/features/auth/AuthContext";
import { isViewer } from "@/lib/api/auth";
import { viewerApi } from "@/lib/api/viewer";
import { useMutation, useQuery } from "@tanstack/react-query";
import { fetchWithRefresh } from "@/lib/api/httpClient";
import {
  cancelDeletion,
  createExportJob,
  deleteAccount,
  getConsentSettings,
  getDeletionStatus,
  getExportJobStatus,
  updateConsentSetting,
} from "@/lib/api/privacy";
import type { ExportJobStatusResponse } from "@/lib/api/privacy";

// 隱私設定類別定義 (Simplified for i18n)
// 只有 collectDailyWatchTime 與 collectChatMessages 真的有
// 強制執行（後端寫入路徑的資格檢查）；其餘 8 個沒有獨立的寫入路徑，都是從
// 同一批原始資料算出來的，開關先設成 disabled 並標示「尚未生效」。
const privacyCategories = [
  {
    id: "watchTime",
    settings: [
      { key: "collectDailyWatchTime", enforced: true },
      { key: "collectWatchTimeDistribution", enforced: false },
      { key: "collectMonthlyAggregates", enforced: false },
    ],
  },
  {
    id: "messages",
    settings: [
      { key: "collectChatMessages", enforced: true },
      { key: "collectInteractions", enforced: false },
      { key: "collectInteractionFrequency", enforced: false },
    ],
  },
  {
    id: "badges",
    settings: [
      { key: "collectBadgeProgress", enforced: false },
      { key: "collectFootprintData", enforced: false },
    ],
  },
  {
    id: "analytics",
    settings: [
      { key: "collectRankings", enforced: false },
      { key: "collectRadarAnalysis", enforced: false },
    ],
  },
];

// 匯出狀態輪詢參數
const EXPORT_POLL_INTERVAL_MS = 2000;
const EXPORT_POLL_MAX_ATTEMPTS = 30;
const EXPORT_POLL_MAX_CONSECUTIVE_FAILURES = 5;
const EXPORT_POLL_MAX_DELAY_MS = 60_000;

interface DataSummary {
  totalMessages: number;
  totalAggregations: number;
  channelCount: number;
  dateRange: {
    oldest: string | null;
    newest: string | null;
  };
}

interface PrivacySettings {
  [key: string]: boolean;
}

export default function ViewerSettingsPage() {
  const t = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const { user, loading, authUnknown, logout } = useAuthSession();
  const [revoking, setRevoking] = useState(false); // Kept for legacy compatibility if needed

  // States merged from PrivacySettingsPage
  const [settings, setSettings] = useState<PrivacySettings>({});
  const [dataSummary, setDataSummary] = useState<DataSummary | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  // pauseCollection 是目前唯一全面生效的開關（所有寫入路徑
  // 都有強制執行），但之前設定頁沒有 UI；補上。
  const [pauseCollection, setPauseCollection] = useState(false);
  const [pauseSaving, setPauseSaving] = useState(false);
  // 以前 privacy settings / deletion-status 讀取失敗都靜默吞掉，
  // 開關顯示預設值（未暫停）、刪除鈕可按，使用者會依錯誤狀態操作。改成記錄
  // 是否載入成功：未成功（載入中或失敗）時停用對應操作，失敗時顯示錯誤。
  const [pauseLoaded, setPauseLoaded] = useState(false);
  const [pauseLoadError, setPauseLoadError] = useState(false);
  const [deletionStatusError, setDeletionStatusError] = useState(false);
  // pref/status 讀取失敗或載入中時 settings 是 {}，各開關顯示
  // 「關閉」且可點，但實際預設是全開，會誤導使用者。pauseCollection：
  // 未載入成功時停用開關、不顯示 Impact 警告，失敗時顯示錯誤。
  const [consentLoaded, setConsentLoaded] = useState(false);
  const [consentLoadError, setConsentLoadError] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  // 刪帳/撤銷送出中停用按鈕，防連點造成狀態與畫面相反
  const [deletionActionInFlight, setDeletionActionInFlight] = useState(false);
  const [deletionStatus, setDeletionStatus] = useState<{
    hasPendingDeletion: boolean;
    remainingDays?: number;
    scheduledAt?: string;
  } | null>(null);
  const [exportStatus, setExportStatus] = useState<{
    isExporting: boolean;
    jobId?: string;
    downloadReady?: boolean;
  }>({ isExporting: false });
  // 狀態訊息改走 settings.dataManagement.* 翻譯，en 語系不再顯示中文。
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  // 元件卸載時中止匯出輪詢迴圈（effect 主體重設，相容 StrictMode 重掛）。
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (!loading && !user && !authUnknown) {
      router.replace("/");
    }
  }, [loading, user, authUnknown, router]);

  // 載入設定（第 6 輪審查 VQ / ARC-6：改 useQuery；整批 Promise.all
  // 與各項失敗各自 catch 的語意保持遷移前行為，retry:false 不自動重試，
  // staleTime 0 每次掛載重抓）。
  const privacyQuery = useQuery({
    queryKey: [
      "viewer",
      "privacy-data",
      (user as { viewerId?: string; twitchUserId?: string } | null)?.viewerId ??
        (user as { twitchUserId?: string } | null)?.twitchUserId ??
        "anonymous",
    ] as const,
    queryFn: async ({ signal }) => {
      // Parallel fetch of settings, summary, and deletion status
      const [consentData, summary, deletionData, privacySettings] = await Promise.all([
        getConsentSettings(signal).catch(() => null),
        viewerApi.getDataSummary().catch(() => null),
        getDeletionStatus(signal).catch(() => null),
        // Promise.resolve：測試裡 viewerApi 是全 mock，getPrivacySettings
        // 沒設返回值時是 undefined，直接 .catch 會拋 TypeError。
        Promise.resolve(viewerApi.getPrivacySettings()).catch(() => null),
      ]);
      return { consentData, summary, deletionData, privacySettings };
    },
    enabled: !!user && !loading,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const privacyLoading = privacyQuery.isPending || privacyQuery.isFetching;

  const privacyData = privacyQuery.data;
  const privacyDataUpdatedAt = privacyQuery.dataUpdatedAt;
  useEffect(() => {
    if (!privacyData) return;
    const { consentData, summary, deletionData, privacySettings } = privacyData;
    // 只有拿到 settings 物件才算載入成功。
    if (consentData && consentData.settings && typeof consentData.settings === "object") {
      setSettings(consentData.settings);
      setConsentLoaded(true);
      setConsentLoadError(false);
    } else {
      setConsentLoadError(true);
    }
    // getPrivacySettings 失敗回 null（不 throw），要明確判斷。
    if (privacySettings && typeof privacySettings.pauseCollection === "boolean") {
      setPauseCollection(privacySettings.pauseCollection);
      setPauseLoaded(true);
      setPauseLoadError(false);
    } else {
      setPauseLoadError(true);
    }
    if (summary) {
      setDataSummary(summary);
    }
    if (deletionData && typeof deletionData.hasPendingDeletion === "boolean") {
      setDeletionStatus(deletionData);
      setDeletionStatusError(false);
    } else {
      setDeletionStatusError(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  // 整批載入拋錯（例如呼叫端同步 throw）：三項都視為未載入。
  const privacyErrorUpdatedAt = privacyQuery.errorUpdatedAt;
  useEffect(() => {
    if (!privacyQuery.isError) return;
    console.error("Failed to load privacy data:", privacyQuery.error);
    setPauseLoadError(true);
    setDeletionStatusError(true);
    setConsentLoadError(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  // 切換/匯出/刪帳改 useMutation（retry 預設 0，不自動重送 POST/PATCH）。
  const toggleConsentMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: boolean }) =>
      updateConsentSetting(key, value),
  });
  const pauseCollectionMutation = useMutation({
    mutationFn: (value: boolean) => viewerApi.updatePrivacySettings(value),
  });
  const exportJobMutation = useMutation({ mutationFn: createExportJob });
  const deleteAccountMutation = useMutation({ mutationFn: deleteAccount });
  const cancelDeletionMutation = useMutation({ mutationFn: cancelDeletion });

  // 切換設定
  const handleToggle = async (key: string) => {
    // 狀態未載入成功時不可切換（不知道目前值）。
    if (!consentLoaded) return;
    const newValue = !settings[key];
    const newSettings = { ...settings, [key]: newValue };
    setSettings(newSettings);

    setIsSaving(true);
    try {
      await toggleConsentMutation.mutateAsync({ key, value: newValue });

      setMessage({ type: "success", text: t("settings.dataManagement.settingsSaved") });
    } catch (error) {
      // 回滾
      setSettings(settings);
      setMessage({ type: "error", text: t("settings.dataManagement.settingsSaveFailed") });
    } finally {
      setIsSaving(false);
      setTimeout(() => setMessage(null), 3000);
    }
  };

  // 切換暫停收集（1：唯一全面生效的開關）
  const handlePauseToggle = async () => {
    // 狀態未載入成功時不可切換（不知道目前值）。
    if (!pauseLoaded) return;
    const newValue = !pauseCollection;
    setPauseCollection(newValue);

    setPauseSaving(true);
    try {
      const result = await pauseCollectionMutation.mutateAsync(newValue);
      // API 失敗回 null，不檢查會誤報已儲存，
      // 使用者以為停止收集、後端其實還在收。
      if (!result || result.success !== true) {
        throw new Error("update privacy settings failed");
      }
      setMessage({ type: "success", text: t("settings.dataManagement.settingsSaved") });
    } catch (error) {
      // 回滾
      setPauseCollection(!newValue);
      setMessage({ type: "error", text: t("settings.dataManagement.settingsSaveFailed") });
    } finally {
      setPauseSaving(false);
      setTimeout(() => setMessage(null), 3000);
    }
  };

  // 請求資料匯出
  const handleExport = async () => {
    setExportStatus({ isExporting: true });
    try {
      const data = await exportJobMutation.mutateAsync();

      if (data.status === "completed") {
        setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: true });
        setMessage({ type: "success", text: t("settings.dataManagement.exportCompleted") });
      } else {
        // 新建 job 是 processing，不能顯示完成；
        // 輪詢狀態直到 downloadReady 或失敗/逾時。
        setExportStatus({ isExporting: true, jobId: data.jobId, downloadReady: false });
        setMessage({ type: "success", text: t("settings.dataManagement.exportProcessing") });
        // 以前單次輪詢失敗（429/網路/逾時/5xx）就整個落到外層 catch，
        // 顯示匯出失敗並清掉 jobId，但後端 job 其實還在跑。改成單次輪詢 try/catch：
        // 失敗略過該輪（429 依 retryAfterMs 延後下一輪），連續失敗達上限才顯示失敗，
        // 且保留 jobId；元件卸載後中止迴圈、不再 setState。
        let consecutiveFailures = 0;
        let nextDelayMs = EXPORT_POLL_INTERVAL_MS;
        for (let attempt = 0; attempt < EXPORT_POLL_MAX_ATTEMPTS; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, nextDelayMs));
          if (unmountedRef.current) return;
          nextDelayMs = EXPORT_POLL_INTERVAL_MS;
          let statusData: ExportJobStatusResponse;
          try {
            statusData = await getExportJobStatus(data.jobId as string);
          } catch (pollError) {
            if (unmountedRef.current) return;
            const { status, retryAfterMs } = (pollError ?? {}) as {
              status?: unknown;
              retryAfterMs?: unknown;
            };
            if (status === 429) {
              // 後端明確要求等待：依 Retry-After 延後，不計入連續失敗
              if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
                nextDelayMs = Math.min(
                  Math.max(retryAfterMs, EXPORT_POLL_INTERVAL_MS),
                  EXPORT_POLL_MAX_DELAY_MS
                );
              }
            } else {
              consecutiveFailures += 1;
              if (consecutiveFailures >= EXPORT_POLL_MAX_CONSECUTIVE_FAILURES) {
                setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: false });
                setMessage({ type: "error", text: t("settings.dataManagement.exportFailed") });
                break;
              }
            }
            if (attempt === EXPORT_POLL_MAX_ATTEMPTS - 1) {
              setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: false });
              setMessage({
                type: "error",
                text: t("settings.dataManagement.exportStillProcessing"),
              });
            }
            continue;
          }
          if (unmountedRef.current) return;
          consecutiveFailures = 0;
          const job: Partial<ExportJobStatusResponse["job"]> = statusData?.job ?? {};
          if (job.downloadReady || job.status === "completed") {
            setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: true });
            setMessage({ type: "success", text: t("settings.dataManagement.exportCompleted") });
            break;
          }
          if (job.status === "failed" || job.status === "expired") {
            setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: false });
            setMessage({ type: "error", text: t("settings.dataManagement.exportFailed") });
            break;
          }
          if (attempt === EXPORT_POLL_MAX_ATTEMPTS - 1) {
            setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: false });
            setMessage({ type: "error", text: t("settings.dataManagement.exportStillProcessing") });
          }
        }
      }
    } catch (error) {
      // 建立 job（POST）失敗：尚無 jobId 可保留
      if (unmountedRef.current) return;
      setExportStatus({ isExporting: false });
      setMessage({ type: "error", text: t("settings.dataManagement.exportFailed") });
    }
    if (unmountedRef.current) return;
    setTimeout(() => setMessage(null), 3000);
  };

  // 下載匯出檔案
  const handleDownload = async () => {
    if (!exportStatus.jobId) return;
    setMessage(null); // 清掉舊失敗訊息
    try {
      const res = await fetchWithRefresh(
        `/api/viewer/privacy/export/${exportStatus.jobId}/download`,
        { credentials: "include" }
      );
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          setExportStatus({ isExporting: false });
        }
        throw new Error("Download failed");
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "viewer-data-export.zip";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch {
      setMessage({ type: "error", text: t("settings.dataManagement.exportFailed") });
      setTimeout(() => setMessage(null), 3000);
    }
  };

  // 以伺服器 deletion-status 對齊畫面（成功與失敗都重抓，
  // 連點或他分頁已操作時 400 不再讓橫幅與實際狀態相反）
  const refreshDeletionStatus = async () => {
    const deletionData = await getDeletionStatus().catch(() => null);
    if (deletionData && typeof deletionData.hasPendingDeletion === "boolean") {
      setDeletionStatus(deletionData);
      setDeletionStatusError(false);
      return deletionData;
    }
    setDeletionStatusError(true);
    return null;
  };

  // 請求刪除帳號 (Replaces Revoke/Clear logic with story 2.5 logic)
  const handleDeleteAccount = async () => {
    if (deletionActionInFlight) return;
    setDeletionActionInFlight(true);
    try {
      await deleteAccountMutation.mutateAsync();
      setShowDeleteModal(false);
      setMessage({
        type: "success",
        text: t("settings.dataManagement.deleteRequested"),
      });
    } catch (error) {
      setMessage({ type: "error", text: t("settings.dataManagement.deleteRequestFailed") });
    } finally {
      await refreshDeletionStatus();
      setDeletionActionInFlight(false);
    }
    setTimeout(() => setMessage(null), 5000);
  };

  // 撤銷刪除請求
  const handleCancelDeletion = async () => {
    if (deletionActionInFlight) return;
    setDeletionActionInFlight(true);
    try {
      await cancelDeletionMutation.mutateAsync();
      setMessage({ type: "success", text: t("settings.dataManagement.deletionCancelled") });
    } catch (error) {
      setMessage({ type: "error", text: t("settings.dataManagement.cancelDeletionFailed") });
    } finally {
      await refreshDeletionStatus();
      setDeletionActionInFlight(false);
    }
    setTimeout(() => setMessage(null), 3000);
  };

  // 日期格式跟隨目前語系，不再寫死 zh-TW。
  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "-";
    return new Date(dateStr).toLocaleDateString(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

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
            role={message.type === "success" ? "status" : "alert"}
            aria-live={message.type === "success" ? "polite" : "assertive"}
            className={`p-4 rounded-xl backdrop-blur-sm border ${
              message.type === "success"
                ? "bg-green-500/20 text-green-300 border-green-500/30"
                : "bg-red-500/20 text-red-300 border-red-500/30"
            }`}
          >
            {message.text}
          </div>
        )}

        {/* 刪除待處理提示（改走 settings.pendingDeletion.* 翻譯） */}
        {deletionStatus?.hasPendingDeletion && (
          <div className="p-4 bg-yellow-900/50 border border-yellow-500 rounded-lg">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-yellow-200">
                  ⚠️ {t("settings.pendingDeletion.title")}
                </h3>
                <p className="text-yellow-200/80 text-sm mt-1">
                  {t("settings.pendingDeletion.message", {
                    days: deletionStatus.remainingDays ?? "-",
                  })}
                </p>
              </div>
              <button
                onClick={handleCancelDeletion}
                disabled={deletionActionInFlight}
                className="px-4 py-2 bg-yellow-600 hover:bg-yellow-700 disabled:opacity-50 rounded-lg text-white transition-colors"
              >
                {t("settings.pendingDeletion.cancelButton")}
              </button>
            </div>
          </div>
        )}

        {/* Profile Section */}
        <section className="theme-card p-4 sm:p-6">
          <h2 className="text-lg sm:text-xl font-semibold mb-4 theme-text-gradient">
            {t("settings.profile")}
          </h2>
          <div className="flex items-center gap-4 sm:gap-6">
            {viewerUser?.avatarUrl && (
              <Image
                src={viewerUser.avatarUrl}
                alt={viewerUser.displayName}
                width={80}
                height={80}
                className="w-16 h-16 sm:w-20 sm:h-20 rounded-full border-2 sm:border-4 border-purple-500/50 object-cover ring-2 sm:ring-4 ring-purple-500/20 flex-shrink-0"
                priority
              />
            )}
            <div className="min-w-0">
              <p className="text-lg sm:text-xl font-medium theme-text-primary truncate">
                {viewerUser?.displayName}
              </p>
              <p className="theme-text-secondary text-sm sm:text-base truncate">
                Twitch ID: {viewerUser?.twitchUserId}
              </p>
              {/* 同意日期文字與格式跟隨語系 */}
              {viewerUser?.consentedAt && (
                <p className="text-xs sm:text-sm theme-text-muted mt-1">
                  {t("settings.consentedAt", {
                    date: new Date(viewerUser.consentedAt).toLocaleDateString(locale),
                  })}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Pause Collection Section (1：唯一全面生效的開關) */}
        <section className="theme-card p-6">
          <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
            {t("settings.privacy.pauseTitle")}
          </h2>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between p-3 bg-white dark:bg-black/20 rounded-lg border border-purple-100 dark:border-white/5 shadow-sm gap-3">
            <div className="flex-1 min-w-0">
              <div className="font-medium theme-text-primary">
                {t("settings.privacy.pauseCollection")}
              </div>
              <div className="theme-text-secondary text-sm">
                {t("settings.privacy.pauseCollectionDesc")}
              </div>
              {pauseLoadError && (
                <div role="alert" className="text-red-600 dark:text-red-400 text-xs mt-1">
                  {t("settings.privacy.pauseLoadError")}
                </div>
              )}
            </div>

            <button
              onClick={handlePauseToggle}
              disabled={pauseSaving || !pauseLoaded}
              role="switch"
              aria-checked={pauseCollection}
              aria-label={t("settings.privacy.pauseCollection")}
              className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 self-end sm:self-center ${
                pauseCollection ? "bg-purple-600" : "bg-gray-400 dark:bg-gray-600"
              } ${pauseSaving || !pauseLoaded ? "opacity-50" : ""}`}
            >
              <span
                className={`absolute top-1 w-4 h-4 bg-white rounded-full transition-transform ${
                  pauseCollection ? "left-7" : "left-1"
                }`}
              />
            </button>
          </div>
        </section>

        {/* Privacy Settings Section (New 2.5 Features) */}
        <section className="theme-card p-6">
          <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
            {t("settings.privacy.title")}
          </h2>
          {/* 同意設定載入失敗提示 */}
          {consentLoadError && (
            <div role="alert" className="text-red-600 dark:text-red-400 text-sm mb-4">
              {t("settings.privacy.consentLoadError")}
            </div>
          )}
          <div className="space-y-6">
            {privacyCategories.map((category) => (
              <div
                key={category.id}
                className="bg-purple-50/50 dark:bg-white/5 rounded-lg p-6 space-y-4 border border-purple-100 dark:border-white/5"
              >
                <div>
                  <h3 className="text-lg font-semibold theme-text-primary">
                    {t(`settings.privacy.${category.id}`)}
                  </h3>
                  <p className="theme-text-muted text-sm">
                    {t(`settings.privacy.${category.id}Desc`)}
                  </p>
                </div>

                <div className="space-y-3">
                  {category.settings.map((setting) => (
                    <div
                      key={setting.key}
                      className="flex flex-col sm:flex-row sm:items-center justify-between p-3 bg-white dark:bg-black/20 rounded-lg border border-purple-100 dark:border-white/5 shadow-sm gap-3"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="font-medium theme-text-primary">
                          {t(`settings.privacy.${setting.key}`)}
                        </div>
                        <div className="theme-text-secondary text-sm">
                          {t(`settings.privacy.${setting.key}Desc`)}
                        </div>
                        {!setting.enforced && (
                          <div className="theme-text-muted text-xs mt-1">
                            {t("settings.privacy.notYetEffective")}
                          </div>
                        )}
                        {consentLoaded && !settings[setting.key] && (
                          <div className="text-yellow-600 dark:text-yellow-400/80 text-xs mt-1">
                            ⚠️ {t(`settings.privacy.${setting.key}Impact`)}
                          </div>
                        )}
                      </div>

                      <button
                        onClick={() => handleToggle(setting.key)}
                        disabled={isSaving || !setting.enforced || !consentLoaded}
                        role="switch"
                        aria-checked={!!settings[setting.key]}
                        aria-label={t(`settings.privacy.${setting.key}`)}
                        className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 self-end sm:self-center ${
                          settings[setting.key] ? "bg-purple-600" : "bg-gray-400 dark:bg-gray-600"
                        } ${isSaving || !setting.enforced || !consentLoaded ? "opacity-50" : ""}`}
                      >
                        <span
                          className={`absolute top-1 w-4 h-4 bg-white rounded-full transition-transform ${
                            settings[setting.key] ? "left-7" : "left-1"
                          }`}
                        />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Data Summary Section */}
        <section className="theme-card p-6">
          <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
            {t("settings.dataSummary.title")}
          </h2>
          {privacyLoading ? (
            <p className="theme-text-muted">{t("common.loading")}</p>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
              <div className="p-3 sm:p-4 bg-gradient-to-br from-blue-500/20 to-blue-600/10 rounded-xl border border-blue-500/20 text-center">
                <p className="text-xl sm:text-2xl font-bold text-blue-400">
                  {dataSummary?.totalMessages.toLocaleString() ?? "-"}
                </p>
                <p className="text-xs sm:text-sm text-blue-300/70">
                  {t("settings.dataSummary.totalMessages")}
                </p>
              </div>
              <div className="p-3 sm:p-4 bg-gradient-to-br from-purple-500/20 to-purple-600/10 rounded-xl border border-purple-500/20 text-center">
                <p className="text-xl sm:text-2xl font-bold text-purple-400">
                  {dataSummary?.channelCount ?? "-"}
                </p>
                <p className="text-xs sm:text-sm text-purple-300/70">
                  {t("settings.dataSummary.followedChannels")}
                </p>
              </div>
              <div className="p-3 sm:p-4 bg-gradient-to-br from-pink-500/20 to-pink-600/10 rounded-xl border border-pink-500/20 text-center">
                <p className="text-xs sm:text-sm font-medium text-pink-400">
                  {formatDate(dataSummary?.dateRange.oldest ?? null)}
                </p>
                <p className="text-xs sm:text-sm text-pink-300/70">
                  {t("settings.dataSummary.oldestRecord")}
                </p>
              </div>
              <div className="p-3 sm:p-4 bg-gradient-to-br from-emerald-500/20 to-emerald-600/10 rounded-xl border border-emerald-500/20 text-center">
                <p className="text-xs sm:text-sm font-medium text-emerald-400">
                  {formatDate(dataSummary?.dateRange.newest ?? null)}
                </p>
                <p className="text-xs sm:text-sm text-emerald-300/70">
                  {t("settings.dataSummary.newestRecord")}
                </p>
              </div>
            </div>
          )}
        </section>

        {/* Data Management Section (Merged with Danger Zone) */}
        <section className="bg-purple-100/30 dark:bg-gray-700/30 backdrop-blur-sm rounded-2xl border border-purple-200 dark:border-white/10 p-6">
          <h2 className="text-xl font-semibold mb-4 theme-text-primary">
            {t("settings.dataManagement.title")}
          </h2>

          <div className="space-y-6">
            {/* Export Data */}
            <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-white/50 dark:bg-white/5 rounded-xl border border-purple-100 dark:border-white/5 gap-4">
              <div>
                <p className="font-medium theme-text-primary">
                  {t("settings.dataManagement.export")}
                </p>
                <p className="text-sm theme-text-muted">
                  {t("settings.dataManagement.exportDesc")}
                </p>
              </div>
              <button
                onClick={exportStatus.downloadReady ? handleDownload : handleExport}
                disabled={exportStatus.isExporting}
                className={`flex-shrink-0 px-6 py-2 rounded-lg font-medium transition-colors ${
                  exportStatus.isExporting
                    ? "bg-gray-400 dark:bg-gray-600 cursor-not-allowed"
                    : exportStatus.downloadReady
                      ? "bg-green-600 hover:bg-green-700 text-white"
                      : "bg-blue-600 hover:bg-blue-700 text-white"
                }`}
              >
                {exportStatus.isExporting
                  ? t("settings.dataManagement.exporting")
                  : exportStatus.downloadReady
                    ? `📥 ${t("settings.dataManagement.download")}`
                    : `📤 ${t("settings.dataManagement.exportButton")}`}
              </button>
            </div>

            {/* Logout */}
            <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-white/50 dark:bg-white/5 rounded-xl border border-purple-100 dark:border-white/5 gap-4">
              <div>
                <p className="font-medium theme-text-primary">{t("common.logout")}</p>
                <p className="text-sm theme-text-muted">
                  {t("settings.dataManagement.logoutDesc")}
                </p>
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
                <p className="font-medium text-red-600 dark:text-red-400">
                  {t("settings.dataManagement.delete")}
                </p>
                <p className="text-sm text-red-500/70 dark:text-red-300/70">
                  {t("settings.dataManagement.deleteDesc")}
                </p>
                {deletionStatusError && (
                  <p role="alert" className="text-sm text-red-600 dark:text-red-400 mt-1">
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

        {/* 隱私政策連結 */}
        <div className="text-center text-gray-400 text-sm">
          <a href="/privacy-policy" className="text-purple-400 hover:text-purple-300 underline">
            {t("settings.privacyPolicy")}
          </a>
        </div>
      </div>

      {/* Delete Confirmation Modal（改走 settings.deleteModal.* 翻譯） */}
      {showDeleteModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label={t("settings.deleteModal.title")}
            onKeyDown={(e) => {
              if (e.key === "Escape") setShowDeleteModal(false);
            }}
            className="bg-gray-800 rounded-lg p-6 max-w-md w-full space-y-4 border border-white/10"
          >
            <h3 className="text-xl font-bold text-red-400">⚠️ {t("settings.deleteModal.title")}</h3>
            <div className="space-y-2 text-gray-300">
              <p>{t("settings.deleteModal.warning")}</p>
              <ul className="list-disc list-inside text-sm space-y-1">
                <li>{t("settings.deleteModal.point1")}</li>
                <li>{t("settings.deleteModal.point2")}</li>
                <li>{t("settings.deleteModal.point3")}</li>
              </ul>
            </div>
            <div className="flex gap-3 pt-4">
              <button
                autoFocus
                onClick={() => setShowDeleteModal(false)}
                className="flex-1 px-4 py-2 bg-gray-600 hover:bg-gray-700 rounded-lg transition-colors text-white"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={deletionActionInFlight}
                className="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg transition-colors text-white"
              >
                {t("settings.deleteModal.confirmButton")}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
