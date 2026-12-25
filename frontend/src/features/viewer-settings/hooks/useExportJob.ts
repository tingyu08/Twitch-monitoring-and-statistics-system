"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation } from "@tanstack/react-query";
import { fetchWithRefresh } from "@/lib/api/httpClient";
import { createExportJob, getExportJobStatus } from "@/lib/api/privacy";
import type { ExportJobStatusResponse } from "@/lib/api/privacy";
import { scheduleMessageClear } from "../settingsMessage";
import type { SetSettingsMessage, SettingsMessage } from "../types";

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
  // ABM：清訊息改身分比對（settingsMessage.ts），ABI 的 timer 保存/
  // 取消點全拆——舊 timer 到期只清自己那則，不再需要取消。
  // 下載防重入：ref 同步擋同 tick 連點/舊 closure，state 停用按鈕。
  const downloadingRef = useRef(false);
  const [isDownloading, setIsDownloading] = useState(false);
  // 匯出世代：下載 pending 期間若開始新匯出，舊下載晚回的失敗
  // 不得清掉新匯出狀態或覆寫其訊息。
  const exportGenerationRef = useRef(0);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const exportJobMutation = useMutation({ mutationFn: createExportJob });

  // 請求資料匯出
  const handleExport = async () => {
    exportGenerationRef.current += 1;
    setExportStatus({ isExporting: true });
    let tailMessage: SettingsMessage | null = null;
    try {
      const data = await exportJobMutation.mutateAsync();
      // 建立中卸載：resolve 後不再 setState/送訊息（比照輪詢 aborted）。
      if (unmountedRef.current) return;

      if (data.status === "completed") {
        setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: true });
        tailMessage = { type: "success", text: t("settings.dataManagement.exportCompleted") };
        setMessage(tailMessage);
      } else {
        // 新建 job 是 processing，不能顯示完成；
        // 輪詢狀態直到 downloadReady 或失敗/逾時。
        setExportStatus({ isExporting: true, jobId: data.jobId, downloadReady: false });
        // processing 訊息沒有自己的清除排程；舊訊息的 timer 身分
        // 不符不會清掉它（ABM），重試 POST 期間舊失敗訊息照常到期清除。
        setMessage({ type: "success", text: t("settings.dataManagement.exportProcessing") });
        const outcome = await pollExportJob(data.jobId, () => unmountedRef.current);
        if (outcome === "aborted") return;
        const completed = outcome === "completed";
        setExportStatus({ isExporting: false, jobId: data.jobId, downloadReady: completed });
        tailMessage = {
          type: completed ? "success" : "error",
          text: t(EXPORT_OUTCOME_MESSAGE_KEYS[outcome]),
        };
        setMessage(tailMessage);
      }
    } catch (error) {
      // 建立 job（POST）失敗：尚無 jobId 可保留
      if (unmountedRef.current) return;
      setExportStatus({ isExporting: false });
      tailMessage = { type: "error", text: t("settings.dataManagement.exportFailed") };
      setMessage(tailMessage);
    }
    if (unmountedRef.current) return;
    if (tailMessage) scheduleMessageClear(setMessage, tailMessage, 3000);
  };

  // 下載匯出檔案
  const handleDownload = async () => {
    const jobId = exportStatus.jobId;
    if (!jobId || downloadingRef.current) return;
    downloadingRef.current = true;
    setIsDownloading(true);
    const generation = exportGenerationRef.current;
    // 404/410：檔案已失效（後端遺失先標 expired 回 404、之後回 410，
    // 兩者使用者要做的都是重新匯出）合併一則；其餘失敗可重試下載。
    let failureKey = "settings.dataManagement.exportDownloadFailed";
    let clearStatusOnFailure = false;
    setMessage(null); // 清掉舊失敗訊息
    try {
      const res = await fetchWithRefresh(`/api/viewer/privacy/export/${jobId}/download`, {
        credentials: "include",
      });
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          failureKey = "settings.dataManagement.exportUnavailable";
          clearStatusOnFailure = true;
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
      // 下載中卸載後失敗：不再送訊息、也不新設無人取消的 timer。
      // 期間已開始新匯出：晚回失敗不清新狀態、不覆寫新訊息。
      if (!unmountedRef.current && generation === exportGenerationRef.current) {
        if (clearStatusOnFailure) {
          setExportStatus({ isExporting: false });
        }
        const message: SettingsMessage = { type: "error", text: t(failureKey) };
        setMessage(message);
        scheduleMessageClear(setMessage, message, 3000);
      }
    } finally {
      downloadingRef.current = false;
      setIsDownloading(false);
    }
  };

  return { exportStatus, isDownloading, handleExport, handleDownload };
}
