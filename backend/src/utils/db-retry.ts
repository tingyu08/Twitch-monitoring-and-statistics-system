/**
 * 資料庫操作重試輔助函數
 * 處理 PostgreSQL 暫時性錯誤（連線中斷、死鎖、transaction 逾時等）
 */

import { logger } from "./logger";
import { isTransientDbError } from "./db-errors";

interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffMultiplier?: number;
  jitterMs?: number;
  shouldRetry?: (error: unknown) => boolean;
}

const DEFAULT_OPTIONS: Required<RetryOptions> = {
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 5000,
  backoffMultiplier: 2,
  jitterMs: 300,
  // 第 6 輪審查 HQ：以 error.code 分類，不再用 Turso 時代的訊息子字串
  shouldRetry: isTransientDbError,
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

/**
 * 批次操作輔助函數，將大批次分割成小批次處理
 * 每個小批次之間有延遲，避免壓垮遠端資料庫
 */
export async function batchOperation<T, R>(
  items: T[],
  operation: (batch: T[]) => Promise<R>,
  options: {
    batchSize?: number;
    delayBetweenBatchesMs?: number;
    onBatchComplete?: (batchIndex: number, total: number) => void;
    fallbackToSingleOnBatchFailure?: boolean;
  } = {}
): Promise<R[]> {
  const {
    batchSize = 10, // Turso Free Tier 優化：減小批次大小
    delayBetweenBatchesMs = 200,
    onBatchComplete,
    fallbackToSingleOnBatchFailure = true,
  } = options;

  const results: R[] = [];
  const totalBatches = Math.ceil(items.length / batchSize);

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchIndex = Math.floor(i / batchSize) + 1;

    try {
      const result = await retryDatabaseOperation(() => operation(batch));
      results.push(result);

      if (onBatchComplete) {
        onBatchComplete(batchIndex, totalBatches);
      }
    } catch (error) {
      logger.error(
        "DB Batch",
        `批次 ${batchIndex}/${totalBatches} 處理失敗`,
        error
      );

      if (fallbackToSingleOnBatchFailure && batch.length > 1) {
        logger.warn("DB Batch", `批次 ${batchIndex} 進入逐筆降級重試模式`);

        for (const item of batch) {
          try {
            const singleResult = await retryDatabaseOperation(() => operation([item]));
            results.push(singleResult);
          } catch (singleError) {
            logger.error("DB Batch", `批次 ${batchIndex} 逐筆重試仍失敗，已跳過一筆資料`, singleError);
          }
        }
      }

      // 繼續處理下一批，不中斷整個流程
    }

    // 批次之間延遲，避免壓垮資料庫
    if (i + batchSize < items.length) {
      await new Promise((resolve) => setTimeout(resolve, delayBetweenBatchesMs));
    }
  }

  return results;
}
