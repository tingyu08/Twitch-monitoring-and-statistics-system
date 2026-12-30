/**
 * 擁有者條件（viewerId／streamerId 等）測試共用 helper。
 *
 * prisma mock 固定回傳本人資料時，正式碼的擁有者條件被刪掉測試照樣綠。
 * 這裡改成依查詢實際帶的 where 篩夾具列：夾具同時放本人與他人的列，
 * 條件少掉或帶錯人，他人的列就會出現在結果裡。
 *
 * - 只支援被測查詢用到的 where 子集；遇到不支援的運算子、或夾具列缺少
 *   條件欄位時一律 throw，不默默當成符合或不符合。
 * - 值為 undefined 視為沒有條件，與 Prisma 相同（帶到 undefined 會查到所有人）。
 * - select、include、orderBy、skip、take 不模擬：列照夾具順序整列回傳，
 *   關聯直接寫在夾具列上。
 */

export type FixtureRow = Record<string, unknown>;

interface QueryArgs {
  where?: FixtureRow;
}

function toComparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function isSame(a: unknown, b: unknown): boolean {
  return toComparable(a) === toComparable(b);
}

function isBefore(a: unknown, b: unknown): boolean {
  // null 與任何值比大小都不成立，同 SQL
  if (a === null || b === null) return false;
  // 斷言成 number 只為了讓型別允許 <，字串照字典序比
  return (toComparable(a) as number) < (toComparable(b) as number);
}

const OPERATORS: Record<string, (value: unknown, operand: unknown) => boolean> = {
  gt: (value, operand) => isBefore(operand, value),
  gte: (value, operand) => isBefore(operand, value) || isSame(value, operand),
  lt: (value, operand) => isBefore(value, operand),
  lte: (value, operand) => isBefore(value, operand) || isSame(value, operand),
  in: (value, operand) => (operand as unknown[]).some((item) => isSame(value, item)),
  // 欄位為 null 時 <> 不成立，同 SQL
  not: (value, operand) => value !== null && !isSame(value, operand),
};

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (typeof condition !== "object" || condition === null || condition instanceof Date) {
    return isSame(value, condition);
  }
  return Object.entries(condition as FixtureRow).every(([operator, operand]) => {
    const matches = OPERATORS[operator];
    if (!matches) throw new Error(`owner-scope：不支援的 where 運算子 ${operator}`);
    return matches(value, operand);
  });
}

function matchesWhere(row: FixtureRow, where: FixtureRow = {}): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (condition === undefined) return true;
    if (field === "OR") {
      return (condition as FixtureRow[]).some((branch) => matchesWhere(row, branch));
    }
    if (!(field in row)) throw new Error(`owner-scope：夾具列缺少條件欄位 ${field}`);
    return matchesCondition(row[field], condition);
  });
}

/** 一張表的查詢方法，依 where 篩 rows；可直接當 prisma model，或接到既有 jest.fn 的 mockImplementation */
export function scopedTable(rows: FixtureRow[]) {
  const filter = (args?: QueryArgs) => rows.filter((row) => matchesWhere(row, args?.where));
  const first = async (args?: QueryArgs) => filter(args)[0] ?? null;
  return {
    findMany: async (args?: QueryArgs) => filter(args),
    findFirst: first,
    findUnique: first,
    groupBy: async (args: QueryArgs & { by: string[] }) => {
      const groups = new Map<string, FixtureRow>();
      for (const row of filter(args)) {
        const group: FixtureRow = {};
        for (const column of args.by) group[column] = row[column];
        groups.set(JSON.stringify(group), group);
      }
      return [...groups.values()];
    },
  };
}

/**
 * raw SQL 沒有 where 物件可篩，改比對文字：把 tagged template 呼叫的參數
 * 還原成單行 SQL，綁定值加單引號代回原位，條件與它綁的值一次比對到。
 */
export function renderRawSql(call: readonly unknown[]): string {
  const [strings, ...values] = call;
  return (strings as string[])
    .map((part, index) => (index === 0 ? part : `'${String(values[index - 1])}'${part}`))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}
