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
// viewer zip 下載逾時分級。zip 已由後端產生好、
// 下載是純傳輸，內容含聚合統計與逐則互動事件/觀看段落
// （補齊後量級更大，無大小上限、
// 逐年累積；極端量級壓縮後數 MB），慢速網路下 fetchWithRefresh
// 預設 60 秒可能永遠下不完且無出路，個資匯出代價高，故下載路徑
// 自帶 180 秒 client 兜底上限（代理可能更早切斷，走既有失敗文案）；
// 一般 API 與收益匯出（檔案小、產生有 25 秒上限）維持 60 秒。
// 各層查證：後端 Node 未設 requestTimeout/headersTimeout（只限
// 收完請求、不切慢速回應）與 server.timeout（預設 0），不擋下載；
// Next Node server 的 rewrite proxy 預設閒置 30 秒（httpxy socket
// setTimeout，無資料才切、非總時長）只影響 dev/self-host，正式
// Vercel 路由層與 VPS 反向代理上限 repo 查不到（待使用者確認，見
// PROJECT-STATUS）；後端重啟 shutdown 約 10 秒切連線。180 秒為含
// refresh 重打的總預算，ensureSession 自身 10 秒不受此 signal
// 控制，實際上限約 190 秒（比照 httpClient 預設 60→約 70 秒）。
const EXPORT_DOWNLOAD_TIMEOUT_MS = 180_000;

const EXPORT_OUTCOME_MESSAGE_KEYS = {
  completed: "settings.dataManagement.exportCompleted",
  failed: "settings.dataManagement.exportFailed",
  stillProcessing: "settings.dataManagement.exportStillProcessing",
  sessionExpired: "settings.dataManagement.exportSessionExpired",
  unavailable: "settings.dataManagement.exportUnavailable",
} as const;

type ExportPollOutcome = keyof typeof EXPORT_OUTCOME_MESSAGE_KEYS | "aborted";

/**
 * 輪詢匯出 job 狀態直到完成/失敗/逾時（自 handleExport 拆出，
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
  // 例外：401 是 httpClient 已試過 refresh 仍救不回的確定性登入
  // 失效（暫時性 refresh 失敗合成 503/429、DB 故障回 503/500，
  // 都不會變 401），再輪詢只會繼續 401，立即停並顯示登入失效文案；
  // 恢復路徑是重新登入後再按匯出，後端回既有 processing/completed
  // job，無損失。403/404 維持重試：403 文案不誤導
  // （重按匯出有效）；404 真終局只剩手動動 DB（cleanup 只標
  // expired 不刪列），立即停只省約 8 秒，而刪帳 raw SQL 刪
  // export_jobs 列、viewer 只匿名化，auth 快取清除前的空窗會回
  // 真 404、下一輪轉 401 登入失效，立即停反而叫已刪帳者重新
  // 匯出；代理層暫時 403/404（設定查不到、無法排除）重試也撐
  // 得過去。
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
      if (status === 401) {
        return "sessionExpired";
      } else if (status === 429) {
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
    if (job.status === "failed") {
      return "failed";
    }
    // expired 是後端明示終態（檔案已失效、主要來自清除訊息把
    // processing job 標 expired），動作是重新匯出而非稍後再試，比照
    // 下載 404/410 用 exportUnavailable。只認 job.status 欄位；HTTP
    // 404 維持重試（定案，勿把 404 接到 unavailable）。
    if (job.status === "expired") {
      return "unavailable";
    }
  }
  return "stillProcessing";
}

/**
 * 資料匯出 job 建立、狀態輪詢與下載（自 page.tsx 拆出，輪詢語意不變）。
 */
export function useExportJob(setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const [exportStatus, setExportStatus] = useState<{
    isExporting: boolean;
    jobId?: string;
    downloadReady?: boolean;
    /** 沿用既有匯出檔時的到期時刻，此前再匯出都拿到同一份。 */
    reusedUntil?: string | null;
  }>({ isExporting: false });

  // 元件卸載時中止匯出輪詢迴圈（effect 主體重設，相容 StrictMode 重掛）。
  const unmountedRef = useRef(false);
  // 清訊息改身分比對（settingsMessage.ts），timer 保存/
  // 取消點全拆——舊 timer 到期只清自己那則，不再需要取消。
  // 下載防重入：ref 同步擋同 tick 連點/舊 closure，state 停用按鈕。
  const downloadingRef = useRef(false);
  // 匯出建立防重入（hook 層防禦）。按鈕 disabled 靠 isExporting
  // state，真人連點多半已被擋；同 tick 程式化呼叫/舊 closure 仍可
  // 重入，兩次各 POST（後端 advisory lock 回同 job、不重複建）但
  // 各自輪詢+送訊息競態。與 downloadingRef 互不干擾：下載 pending
  // 期間仍可開始新匯出（晚回守衛靠 generation）。
  const exportingRef = useRef(false);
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
    if (exportingRef.current) return;
    exportingRef.current = true;
    try {
      await runExport();
    } finally {
      // runExport 尾端 setExportStatus(isExporting:false) 到 return
      // 之間無 await，ref 在按鈕重新可按前放開；勿在該段插入 await。
      exportingRef.current = false;
    }
  };

  const runExport = async () => {
    exportGenerationRef.current += 1;
    setExportStatus({ isExporting: true });
    let tailMessage: SettingsMessage | null = null;
    try {
      const data = await exportJobMutation.mutateAsync();
      // 建立中卸載：resolve 後不再 setState/送訊息（比照輪詢 aborted）。
      if (unmountedRef.current) return;

      if (data.status === "completed") {
        // 新建 job 一律是 processing，POST 直接回 completed 只有後端
        // 沿用有效期內既有檔一種情況：內容停在當時，不能顯示匯出
        // 完成，須告知是舊檔與何時才能重新產生。
        setExportStatus({
          isExporting: false,
          jobId: data.jobId,
          downloadReady: true,
          reusedUntil: data.expiresAt,
        });
        tailMessage = { type: "success", text: t("settings.dataManagement.exportReused") };
        setMessage(tailMessage);
      } else {
        // 新建 job 是 processing，不能顯示完成；
        // 輪詢狀態直到 downloadReady 或失敗/逾時。
        setExportStatus({ isExporting: true, jobId: data.jobId, downloadReady: false });
        // processing 訊息沒有自己的清除排程；舊訊息的 timer 身分
        // 不符不會清掉它，重試 POST 期間舊失敗訊息照常到期清除。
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
      // 401 是 refresh 也救不回的登入失效（httpClient 已試過
      // refresh），「稍後再試」誤導，比照下載 401 用登入失效文案。
      const status = (error as { status?: unknown } | null)?.status;
      tailMessage = {
        type: "error",
        text: t(
          status === 401
            ? "settings.dataManagement.exportSessionExpired"
            : "settings.dataManagement.exportFailed"
        ),
      };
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
    // 401（refresh unauthorized 回原 401、或重打仍 401）是登入
    // 失效，「稍後再試」誤導，改登入失效文案且保留 job（另一分頁
    // 同帳號重新登入後可直接重試；同分頁重登入後重新匯出，後端回
    // 既有 completed job 無損失）。403 併入 exportUnavailable+清
    // 狀態：角色不符到不了此端點（streamer 含 viewer 權限），只剩
    // job 非本人（他分頁換帳號的短窗），動作同為重新匯出、不另開 key。
    let failureKey = "settings.dataManagement.exportDownloadFailed";
    let clearStatusOnFailure = false;
    // 下載開始送 success 訊息播報（比照 exportProcessing，無
    // 清除排程、下載有 180 秒上限不會永駐），同時清掉舊失敗訊息；
    // 成功改送 exportDownloadCompleted、失敗由既有 error 訊息取代，
    // 不雙播。原 setMessage(null) 只清不播，螢幕閱讀器使用者按了下載後
    // 按鈕變 disabled（焦點掉回 body）且文字變化不播，長下載全程無聲。
    setMessage({ type: "success", text: t("settings.dataManagement.downloading") });
    try {
      // signal 在 try 內建立（同步拋錯也走 catch/finally，
      // downloadingRef 不會卡住）；自帶 signal 不用預設 60 秒。
      const res = await fetchWithRefresh(`/api/viewer/privacy/export/${jobId}/download`, {
        credentials: "include",
        signal: AbortSignal.timeout(EXPORT_DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (res.status === 401) {
          failureKey = "settings.dataManagement.exportSessionExpired";
        } else if (res.status === 403 || res.status === 404 || res.status === 410) {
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
      // 成功播報（a.click 只交給瀏覽器，文案指向下載項目）；
      // 守衛只包訊息不包 click——卸載/新匯出取代後檔案照存，只不
      // 覆寫訊息（比照失敗路徑的 generation+unmounted 守衛）。
      if (!unmountedRef.current && generation === exportGenerationRef.current) {
        const message: SettingsMessage = {
          type: "success",
          text: t("settings.dataManagement.exportDownloadCompleted"),
        };
        setMessage(message);
        scheduleMessageClear(setMessage, message, 3000);
      }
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
