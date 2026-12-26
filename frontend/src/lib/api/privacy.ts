import { httpClient } from "./httpClient";
import type { components } from "./openapi-types";

/**
 * 隱私端點回應型別。
 *
 * 形狀對照後端 viewer-privacy.controller.ts 的 res.json(...)：
 * 後端改欄位名時，前端使用處會先在編譯期爆掉，不再靠 any 默默吃掉。
 */

/**
 * 型別改由 openapi.yaml 產生（見 streamer.ts
 * 慣例），本檔只保留前端名稱別名與守衛。ConsentSettings 是
 * consentVersion 字串 + 10 個 collect* boolean（拆分後形狀）。
 */
type Schemas = components["schemas"];

export type ConsentSettings = Schemas["ConsentSettings"];
export type ConsentCollectKey = Extract<keyof ConsentSettings, `collect${string}`>;

/** GET /api/viewer/pref/status */
export type ConsentSettingsResponse = Schemas["ConsentSettingsResponse"];

/** GET /api/viewer/privacy/deletion-status（無待刪除請求時只有 hasPendingDeletion） */
export type DeletionStatusResponse = Schemas["DeletionStatusResponse"];

/** POST /api/viewer/privacy/export（成功時 jobId/status/expiresAt 必回，/） */
export type ExportJobCreateResponse = Schemas["ExportJobCreateResponse"];

/** GET /api/viewer/privacy/export/:jobId */
export type ExportJobStatusResponse = Schemas["ExportJobStatusResponse"];

/** POST /api/viewer/privacy/delete-account（成功時 scheduledAt 必回，/） */
export type DeleteAccountResponse = Schemas["DeleteAccountResponse"];

/** GET /api/viewer/privacy/settings（viewerApi.getPrivacySettings） */
export type PrivacySettingsResponse = Schemas["PrivacySettingsResponse"];

/** GET /api/viewer/privacy/data-summary（viewerApi.getDataSummary） */
export type DataSummaryResponse = Schemas["DataSummaryResponse"];

/**
 * 隱私端點回應的手寫型別守衛（frontend 無 zod）。
 * 只驗 UI 依賴的欄位、允許額外欄位與部分欄位缺席（e2e mock 與後端
 * 變體都可能只回子集）；optional 欄位存在才驗型別。守衛過嚴的代價
 * 是把已成功的隱私操作顯示成失敗（尤其 delete-account 後端已受理
 * 才被守衛擋下），故寧寬勿嚴，形狀全錯（HTML/{}）仍擋得住。
 */
function isRecord(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

function optionalString(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "string";
}

function optionalNullableString(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || obj[key] === null || typeof obj[key] === "string";
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "boolean";
}

function optionalNumber(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "number";
}

export function isConsentSettingsResponse(data: unknown): data is ConsentSettingsResponse {
  if (!isRecord(data) || typeof data.hasConsent !== "boolean" || !isRecord(data.settings)) {
    return false;
  }
  // 存在的 collect* 開關必須是 boolean；不要求 10 個鍵全到
  for (const [key, value] of Object.entries(data.settings)) {
    if (key.startsWith("collect") && typeof value !== "boolean") return false;
  }
  return (
    optionalBoolean(data, "success") &&
    optionalNullableString(data, "consentGivenAt") &&
    optionalString(data.settings, "consentVersion")
  );
}

/** ConsentBanner 只讀 hasConsent，用子集守衛避免 settings 形狀變化誤殺 banner。 */
export function isHasConsentResponse(data: unknown): data is { hasConsent: boolean } {
  return isRecord(data) && typeof data.hasConsent === "boolean";
}

export function isDeletionStatusResponse(data: unknown): data is DeletionStatusResponse {
  return (
    isRecord(data) &&
    typeof data.hasPendingDeletion === "boolean" &&
    optionalString(data, "status") &&
    optionalString(data, "requestedAt") &&
    optionalString(data, "scheduledAt") &&
    optionalNumber(data, "remainingDays") &&
    optionalBoolean(data, "canCancel")
  );
}

export function isExportJobCreateResponse(data: unknown): data is ExportJobCreateResponse {
  return (
    isRecord(data) &&
    typeof data.jobId === "string" &&
    typeof data.status === "string" &&
    optionalBoolean(data, "success") &&
    optionalString(data, "message") &&
    optionalNullableString(data, "expiresAt")
  );
}

export function isExportJobStatusResponse(data: unknown): data is ExportJobStatusResponse {
  if (!isRecord(data) || !isRecord(data.job)) return false;
  const job = data.job;
  return (
    typeof job.status === "string" &&
    typeof job.downloadReady === "boolean" &&
    optionalBoolean(data, "success") &&
    optionalString(job, "id") &&
    optionalString(job, "createdAt") &&
    optionalNullableString(job, "expiresAt") &&
    optionalNullableString(job, "errorMessage")
  );
}

export function isDeleteAccountResponse(data: unknown): data is DeleteAccountResponse {
  // 後端已受理刪除才回 200；守衛只認 success===true，
  // 其餘欄位存在才驗，避免已受理卻顯示「刪除失敗」。
  return (
    isRecord(data) &&
    data.success === true &&
    optionalString(data, "message") &&
    optionalString(data, "scheduledAt") &&
    optionalNumber(data, "coolingPeriodDays")
  );
}

/**
 * 隱私端點呼叫（設定頁改 useQuery/useMutation，
 * 抓取集中在這裡）。呼叫形狀與遷移前頁面內 httpClient 相同。
 */
export function getConsentSettings(signal?: AbortSignal): Promise<ConsentSettingsResponse> {
  return httpClient<ConsentSettingsResponse>("/api/viewer/pref/status", {
    ...(signal ? { signal } : {}),
    validate: isConsentSettingsResponse,
  });
}

export function updateConsentSettings(
  settings: Partial<Record<ConsentCollectKey, boolean>>
): Promise<unknown> {
  return httpClient("/api/viewer/pref/status", {
    method: "PATCH",
    body: JSON.stringify(settings),
  });
}

export function updateConsentSetting(key: string, value: boolean): Promise<unknown> {
  return updateConsentSettings({ [key]: value } as Partial<Record<ConsentCollectKey, boolean>>);
}

export function getDeletionStatus(signal?: AbortSignal): Promise<DeletionStatusResponse> {
  return httpClient<DeletionStatusResponse>("/api/viewer/privacy/deletion-status", {
    ...(signal ? { signal } : {}),
    validate: isDeletionStatusResponse,
  });
}

export function createExportJob(): Promise<ExportJobCreateResponse> {
  return httpClient<ExportJobCreateResponse>("/api/viewer/privacy/export", {
    method: "POST",
    validate: isExportJobCreateResponse,
  });
}

export function getExportJobStatus(jobId: string): Promise<ExportJobStatusResponse> {
  return httpClient<ExportJobStatusResponse>(`/api/viewer/privacy/export/${jobId}`, {
    validate: isExportJobStatusResponse,
  });
}

export function deleteAccount(): Promise<DeleteAccountResponse> {
  return httpClient<DeleteAccountResponse>("/api/viewer/privacy/delete-account", {
    method: "POST",
    validate: isDeleteAccountResponse,
  });
}

export function cancelDeletion(): Promise<unknown> {
  return httpClient("/api/viewer/privacy/cancel-deletion", {
    method: "POST",
  });
}
