export function getSingleStringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    const firstValue: unknown = value[0];
    return typeof firstValue === "string" ? firstValue : undefined;
  }

  return undefined;
}

export function getStringWithDefault(value: unknown, fallback: string): string {
  return getSingleStringValue(value) ?? fallback;
}

/**
 * req.body / req.cookies 型別是 any，
 * 直接解構會讓未驗證輸入以 any 流入。先以 unknown 收下再窄化：
 * getRecordField 取欄位原值（存在性判斷用，CSRF state cookie 非字串
 * 也要視為「有帶」走比對失敗，不可當沒帶跳過檢查），getStringField
 * 只在值為字串時回傳，其餘 undefined。
 */
export function getRecordField(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object") {
    return (value as Record<string, unknown>)[key];
  }
  return undefined;
}

export function getStringField(value: unknown, key: string): string | undefined {
  const field = getRecordField(value, key);
  return typeof field === "string" ? field : undefined;
}
