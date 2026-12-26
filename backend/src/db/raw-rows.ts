/**
 * raw SQL 列型別同源工具。
 *
 * $queryRaw<T> 的 T 是手寫斷言，SQL 改欄位/型別時編譯器不會發現。
 * 兩層處置：
 * - 純欄位投影（SELECT/RETURNING 模型欄位）：型別參數用
 *   Pick<Model, ...>（Prisma 產生型別），欄位改名/刪欄編譯期就紅。
 *   有寫入副作用的查詢（INSERT/UPDATE/DELETE ... RETURNING）只走
 *   這層，不做執行期驗證——驗證丟錯時寫入已發生（flush 重試用盡
 *   會永久丟訊息、token 輪替世代已推進但使用者拿不到新 token）。
 * - 聚合/轉型/LEFT JOIN 等非投影列：co-located zod schema 驗證，
 *   型別由 schema 推導。parse 失敗丟 RawRowValidationError
 *   （帶查詢標籤與欄位路徑、不帶值），不回退假資料——形狀漂移
 *   應在 log/監控暴露，而不是靜默算錯。
 *
 * 原始型別對照 Prisma $queryRaw 的實際反序列化：
 * - Int/Float 欄位與 COUNT/SUM(Int) 的 CAST 後值：number
 * - SUM(Int)/COUNT(*) 未 CAST：bigint（嚴格只收 bigint，邊界轉
 *   安全整數 number，避免 bigint 進快取 JSON.stringify 丟錯）
 * - SUM(bigint)/AVG：numeric，Prisma 轉 Decimal 物件
 * - date/timestamp 欄位：Date（UTC）
 * - boolean 欄位/比較運算：boolean
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";

export class RawRowValidationError extends Error {
  readonly label: string;
  readonly paths: string[];

  constructor(label: string, paths: string[]) {
    super(`raw SQL 列形狀不符（${label}）：${paths.join(", ")}`);
    this.name = "RawRowValidationError";
    this.label = label;
    this.paths = paths;
  }
}

/** bigint 聚合值轉安全整數 number；超出安全範圍視為形狀漂移丟錯。 */
export const rawBigIntToNumber = z.bigint().transform((value, ctx) => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    ctx.addIssue({ code: "custom", message: "bigint 超出安全整數範圍" });
    return z.NEVER;
  }
  return Number(value);
});

/** numeric（SUM(bigint)/AVG）Prisma 回 Decimal 物件，轉 number。 */
export const rawDecimalToNumber = z
  .custom<Prisma.Decimal>(
    (value) => typeof Prisma.Decimal === "function" && value instanceof Prisma.Decimal,
    { message: "expected Decimal" }
  )
  .transform((value) => value.toNumber());

/**
 * 聚合數值欄位：依 SQL 寫法可能回 number/bigint/Decimal。
 * 統一轉 number；字串數字不收（那是舊 SQLite 時代的型別，
 * PostgreSQL 不回字串，出現代表 SQL 被改成 text 轉型）。
 */
export const rawAggregateNumber = z.union([z.number(), rawBigIntToNumber, rawDecimalToNumber]);

export const rawDate = z.date();

/** 驗證 raw 列陣列；label 用查詢用途命名（不含使用者資料）。 */
export function parseRawRows<T>(label: string, schema: z.ZodType<T>, rows: unknown): T[] {
  const result = z.array(schema).safeParse(rows);
  if (!result.success) {
    const paths = result.error.issues.map((issue) => issue.path.join(".") || "(root)");
    throw new RawRowValidationError(label, [...new Set(paths)]);
  }
  return result.data;
}
