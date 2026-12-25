"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation } from "@tanstack/react-query";
import { fetchWithRefresh } from "@/lib/api/httpClient";
import { createExportJob, getExportJobStatus } from "@/lib/api/privacy";
import type { ExportJobStatusResponse } from "@/lib/api/privacy";
import type { SetSettingsMessage } from "../types";

// 匯出狀態輪詢參數
const EXPORT_POLL_INTERVAL_MS = 2000;
const EXPORT_POLL_MAX_ATTEMPTS = 30;
const EXPORT_POLL_MAX_CONSECUTIVE_FAILURES = 5;
const EXPORT_POLL_MAX_DELAY_MS = 60_000;

const EXPORT_OUTCOME_MESSAGE_KEYS = {
  completed: "settings.dataManagement.exportCompleted",
  failed: "settings.dataManagement.exportFailed",
  stillProcessing: "settings.dataManagement.exportStillProcessing",
} as const;

type ExportPollOutcome = keyof typeof EXPORT_OUTCOME_MESSAGE_KEYS | "aborted";

/**
 * 輪詢匯出 job 狀態直到完成/失敗/逾時（ABC 自 handleExport 拆出，
 * 輪詢語意不變）。迴圈內不直接 setState：所有狀態與訊息都在終局點，
 * 只回 outcome 由 caller 一次套用；卸載回 aborted，caller 直接 return
 * 跳過尾端清訊息計時（與原迴圈內 return 等價）。
 */
async function pollExportJob(
  jobId: string,
  isUnmounted: () => boolean
): Promise<ExportPollOutcome> {
  // 以前單次輪詢失敗（429/網路/逾時/5xx）就整個落到外層 catch，
  // 顯示匯出失敗並清掉 jobId，但後端 job 其實還在跑。改成單次輪詢 try/catch：
  // 失敗略過該輪（429 依 retryAfterMs 延後下一輪），連續失敗達上限才顯示失敗，
  // 且保留 jobId；元件卸載後中止迴圈、不再 setState。
  let consecutiveFailures = 0;
  let nextDelayMs = EXPORT_POLL_INTERVAL_MS;
  for (let attempt = 0; attempt < EXPORT_POLL_MAX_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, nextDelayMs));
    if (isUnmounted()) return "aborted";
    nextDelayMs = EXPORT_POLL_INTERVAL_MS;
    let statusData: ExportJobStatusResponse;
    try {
      statusData = await getExportJobStatus(jobId);
    } catch (pollError) {
      if (isUnmounted()) return "aborted";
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
          return "failed";
        }
      }
      continue;
    }
    if (isUnmounted()) return "aborted";
    consecutiveFailures = 0;
    const job: Partial<ExportJobStatusResponse["job"]> = statusData?.job ?? {};
    if (job.downloadReady || job.status === "completed") {
      return "completed";
    }
    if (job.status === "failed" || job.status === "expired") {
      return "failed";
    }
  }
  return "stillProcessing";
}

/**
 * 資料匯出 job 建立、狀態輪詢與下載（VX 自 page.tsx 拆出，輪詢語意不變）。
 */
export function useExportJob(setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const [exportStatus, setExportStatus] = useState<{
    isExporting: boolean;
    jobId?: string;
    downloadReady?: boolean;
  }>({ isExporting: false });

  // 元件卸載時中止匯出輪詢迴圈（effect 主體重設，相容 StrictMode 重掛）。
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const exportJobMutation = useMutation({ mutationFn: createExportJob });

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
        const outcome = await pollExportJob(data.jobId, () => unmountedRef.current);
        if (outcome === "aborted") return;
        const completed = outcome === "completed";
        setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: completed });
        setMessage({
          type: completed ? "success" : "error",
          text: t(EXPORT_OUTCOME_MESSAGE_KEYS[outcome]),
        });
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

  return { exportStatus, handleExport, handleDownload };
}
