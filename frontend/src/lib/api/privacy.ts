import { httpClient } from "./httpClient";

/**
 * 隱私端點回應型別（第 6 輪審查 VJ / TYP-3）。
 *
 * 形狀對照後端 viewer-privacy.controller.ts 的 res.json(...)：
 * 後端改欄位名時，前端使用處會先在編譯期爆掉，不再靠 any 默默吃掉。
 */

/**
 * 後端 PRIVACY_COLLECT_FIELDS（privacy-consent.service.ts）的 10 個
 * collect* 開關。WE/TYP-2：settings 實際還含字串 consentVersion，
 * 先前標 Record<string, boolean> 是漂移。
 */
export type ConsentCollectKey =
  | "collectDailyWatchTime"
  | "collectWatchTimeDistribution"
  | "collectMonthlyAggregates"
  | "collectChatMessages"
  | "collectInteractions"
  | "collectInteractionFrequency"
  | "collectBadgeProgress"
  | "collectFootprintData"
  | "collectRankings"
  | "collectRadarAnalysis";

export type ConsentSettings = Record<ConsentCollectKey, boolean> & {
  consentVersion: string;
};

/** GET /api/viewer/pref/status */
export interface ConsentSettingsResponse {
  success: boolean;
  settings: ConsentSettings;
  hasConsent: boolean;
  consentGivenAt: string | null;
}

/** GET /api/viewer/privacy/deletion-status（無待刪除請求時只有 hasPendingDeletion） */
export interface DeletionStatusResponse {
  hasPendingDeletion: boolean;
  status?: string;
  requestedAt?: string;
  scheduledAt?: string;
  remainingDays?: number;
  canCancel?: boolean;
}

/** POST /api/viewer/privacy/export（成功時 jobId/status/expiresAt 必回，WE/TYP-2 改必填） */
export interface ExportJobCreateResponse {
  success: boolean;
  message: string;
  jobId: string;
  status: string;
  expiresAt: string | null;
}

/** GET /api/viewer/privacy/export/:jobId */
export interface ExportJobStatusResponse {
  success: boolean;
  job: {
    id: string;
    status: string;
    createdAt: string;
    expiresAt: string | null;
    errorMessage: string | null;
    downloadReady: boolean;
  };
}

/** POST /api/viewer/privacy/delete-account（成功時 scheduledAt 必回，WE/TYP-2 改必填） */
export interface DeleteAccountResponse {
  success: boolean;
  message: string;
  scheduledAt: string;
  coolingPeriodDays: number;
}

/**
 * 隱私端點呼叫（第 6 輪審查 VQ / ARC-6：設定頁改 useQuery/useMutation，
 * 抓取集中在這裡）。呼叫形狀與遷移前頁面內 httpClient 相同。
 */
export function getConsentSettings(signal?: AbortSignal): Promise<ConsentSettingsResponse> {
  return httpClient<ConsentSettingsResponse>("/api/viewer/pref/status", { signal });
}

export function updateConsentSetting(key: string, value: boolean): Promise<unknown> {
  return httpClient("/api/viewer/pref/status", {
    method: "PATCH",
    body: JSON.stringify({ [key]: value }),
  });
}

export function getDeletionStatus(signal?: AbortSignal): Promise<DeletionStatusResponse> {
  return httpClient<DeletionStatusResponse>("/api/viewer/privacy/deletion-status", { signal });
}

export function createExportJob(): Promise<ExportJobCreateResponse> {
  return httpClient<ExportJobCreateResponse>("/api/viewer/privacy/export", {
    method: "POST",
  });
}

export function getExportJobStatus(jobId: string): Promise<ExportJobStatusResponse> {
  return httpClient<ExportJobStatusResponse>(`/api/viewer/privacy/export/${jobId}`);
}

export function deleteAccount(): Promise<DeleteAccountResponse> {
  return httpClient<DeleteAccountResponse>("/api/viewer/privacy/delete-account", {
    method: "POST",
  });
}

export function cancelDeletion(): Promise<unknown> {
  return httpClient("/api/viewer/privacy/cancel-deletion", {
    method: "POST",
  });
}
