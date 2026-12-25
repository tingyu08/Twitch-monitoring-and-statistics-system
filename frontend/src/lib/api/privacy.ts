/**
 * 隱私端點回應型別（第 6 輪審查 VJ / TYP-3）。
 *
 * 形狀對照後端 viewer-privacy.controller.ts 的 res.json(...)：
 * 後端改欄位名時，前端使用處會先在編譯期爆掉，不再靠 any 默默吃掉。
 */

/** GET /api/viewer/pref/status */
export interface ConsentSettingsResponse {
  success: boolean;
  settings: Record<string, boolean>;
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

/** POST /api/viewer/privacy/export */
export interface ExportJobCreateResponse {
  success: boolean;
  message: string;
  jobId?: string;
  status?: string;
  expiresAt?: string | null;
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

/** POST /api/viewer/privacy/delete-account */
export interface DeleteAccountResponse {
  success: boolean;
  message: string;
  scheduledAt?: string;
}
