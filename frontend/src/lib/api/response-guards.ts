/**
 * httpClient 回應守衛的共用原語。
 *
 * lib/api 的 httpClient 呼叫共 40 處，其中 32 處帶 validate
 * 守衛；其餘 8 處不消費回應（void），明列豁免（清單與掃描在
 * response-guards.test.ts）。消費回應的呼叫形狀錯誤時會靜默
 * 變成空清單/空表單/render 錯誤。本檔提供
 * 寧寬勿嚴的原語：只驗 UI 依賴的錨點欄位與「存在才驗型別」的
 * optional 欄位，允許額外欄位與子集回應（e2e mock、後端變體）；
 * 形狀全錯（HTML、{}、陣列/物件互換）仍擋得住。frontend 無 zod，
 * 不為此加相依。
 */
export function isRecord(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

export function optionalString(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "string";
}

export function optionalNullableString(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || obj[key] === null || typeof obj[key] === "string";
}

export function optionalBoolean(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "boolean";
}

export function optionalNumber(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === undefined || typeof obj[key] === "number";
}

/** 陣列回應：必須是陣列且每筆是物件（空陣列合法）。 */
export function isRecordArray(data: unknown): data is Record<string, unknown>[] {
  return Array.isArray(data) && data.every(isRecord);
}

/** 物件回應中的陣列欄位：存在時必須是物件陣列；required 時不可缺席。 */
export function arrayField(obj: Record<string, unknown>, key: string, required = false): boolean {
  if (obj[key] === undefined) return !required;
  return isRecordArray(obj[key]);
}

/** 字串陣列欄位（如 tags/listening）：存在時每筆必須是字串。 */
export function optionalStringArray(obj: Record<string, unknown>, key: string): boolean {
  const value = obj[key];
  return (
    value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}
