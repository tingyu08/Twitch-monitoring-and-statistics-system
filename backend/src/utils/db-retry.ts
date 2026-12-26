/**
 * 資料庫操作重試輔助函數
 * 處理 PostgreSQL 暫時性錯誤（連線中斷、死鎖、transaction 逾時等）
 */

import { logger } from "./logger";
import { isStatementTimeoutError, isTransientDbError } from "./db-errors";

interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffMultiplier?: number;
  jitterMs?: number;
  shouldRetry?: (error: unknown) => boolean;
  // 熱路徑呼叫端自己節流 log 時關閉內建 warn
  silent?: boolean;
  // VW：每次確定要重試、sleep 前呼叫（attempt 為剛失敗的嘗試序號，從 1 起），
  // 讓呼叫端保留自己的逐次 warn，不必手刻重試迴圈。最後一次失敗不呼叫。
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

const DEFAULT_OPTIONS: Required<RetryOptions> = {
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 5000,
  backoffMultiplier: 2,
  jitterMs: 300,
  // 以 error.code 分類，不比對訊息子字串（文案改版不影響重試判定）
  // ADP：57014 雖列 transient（可重排），立即重試會把剛被
  // statement_timeout 砍掉的長語句馬上再跑、再占一輪逾時，排除。
  shouldRetry: (error) => isTransientDbError(error) && !isStatementTimeoutError(error),
  silent: false,
  onRetry: () => undefined,
};

/**
 * 使用指數退避策略重試資料庫操作
 */
export async function retryDatabaseOperation<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let lastError: unknown;
  let delay = opts.initialDelayMs;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      // 如果不應該重試，或已達到最大重試次數，直接拋出錯誤
      if (!opts.shouldRetry(error) || attempt === opts.maxRetries) {
        if (!opts.silent)
          logger.warn(
            "DB Retry",
            `資料庫操作重試失敗 (attempt ${attempt + 1}/${opts.maxRetries + 1})，放棄重試: ${
              error instanceof Error ? error.message.substring(0, 120) : String(error)
            }`
          );
        throw error;
      }

      // 記錄重試資訊（使用 debug 級別減少日誌噪音）
      const jitter = opts.jitterMs > 0 ? Math.floor(Math.random() * opts.jitterMs) : 0;
      const sleepMs = delay + jitter;

      opts.onRetry(error, attempt + 1, sleepMs);

      logger.debug(
        "DB Retry",
        `資料庫操作失敗，將在 ${sleepMs}ms 後重試 (嘗試 ${attempt + 1}/${opts.maxRetries}): ${
          error instanceof Error ? error.message.substring(0, 50) : String(error)
        }`
      );

      // 等待後重試
      await new Promise((resolve) => setTimeout(resolve, sleepMs));

      // 指數退避，但不超過最大延遲
      delay = Math.min(delay * opts.backoffMultiplier, opts.maxDelayMs);
    }
  }

  // 理論上不會執行到這裡，但為了 TypeScript 類型安全
  throw lastError;
}

// 移除未使用的 batchOperation。
