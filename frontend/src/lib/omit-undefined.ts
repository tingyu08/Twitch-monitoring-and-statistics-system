/**
 * 把值為 undefined 的鍵移除，回傳目標型別。
 *
 * exactOptionalPropertyTypes 下，optional 欄位「缺席」與「明確
 * undefined」是兩種狀態：API payload 與內部 DTO 多數只認缺席。
 * 呼叫端手邊的值型別是 `T | undefined` 時，用本函式在邊界一次
 * 轉成缺席，避免逐處條件 spread。React props 邊界則在 props
 * 型別明寫 `| undefined`，不走本函式。
 */
export function omitUndefined<T extends object>(value: { [K in keyof T]: T[K] | undefined }): T {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result as T;
}

/** Partial 的 exactOptional 版：欄位可缺席也可明確 undefined（測試 mock 用）。 */
export type PartialWithUndefined<T> = { [K in keyof T]?: T[K] | undefined };
