/**
 * 第 6 輪審查 LQ：不可重試錯誤（權限不足、超過上限、無有效 token 等，
 * 重試結果相同只浪費 API 額度）。佇列以 retryable === false 旗標判斷
 * （duck-typed，跨模組與 mock 都有效）：BullMQ 轉 UnrecoverableError，
 * MemoryQueue 直接放棄不排重試。
 */
export class NonRetryableError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = "NonRetryableError";
  }
}

export function isNonRetryableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === false
  );
}
