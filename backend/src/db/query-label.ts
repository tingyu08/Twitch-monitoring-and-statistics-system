/**
 * AEJ（rescore-2 #9）：慢查詢歸因標籤。
 *
 * raw SQL 在 Prisma $allOperations 只看得到 operation
 * （$queryRaw/$executeRaw），分不出是哪一句。呼叫點用
 * withQueryLabel 包住查詢，slow-query-logger 讀 label 分桶；
 * 沒掛 label 的 raw SQL 另有 SQL 指紋自動歸因（見
 * slow-query-logger 的 sqlFingerprint），label 是附加資訊、
 * 不取代指紋（同一 label 內多句 SQL 仍靠指紋分開）。
 *
 * PrismaPromise 是惰性的（.then 才執行），所以 withQueryLabel
 * 必須在 ALS 範圍內 await，否則查詢開始時 context 已消失。
 * 巢狀時內層覆寫外層。陣列式 $transaction([...]) 不能包
 * label（async 包裝後不再是 PrismaPromise），互動式交易可以。
 */
import { AsyncLocalStorage } from "node:async_hooks";

const queryLabelContext = new AsyncLocalStorage<string>();

export async function withQueryLabel<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return queryLabelContext.run(label, async () => await fn());
}

export function getQueryLabel(): string | undefined {
  return queryLabelContext.getStore();
}
