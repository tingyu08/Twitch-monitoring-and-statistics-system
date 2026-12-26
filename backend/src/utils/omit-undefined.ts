/**
 * 把值為 undefined 的鍵移除，回傳目標型別。
 *
 * exactOptionalPropertyTypes 下，optional 欄位「缺席」與「明確
 * undefined」是兩種狀態：Prisma data、內部 DTO 與 options 物件
 * 多數只認缺席（Prisma 語意即忽略該欄位）。呼叫端手邊的值型別
 * 是 `T | undefined` 時，用本函式在邊界一次轉成缺席，避免逐處
 * 條件 spread。注意：where 條件不可用本函式——條件消失會變成
 * 全表符合，where 必須先檢查再查。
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
