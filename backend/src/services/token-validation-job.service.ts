/**
 * Validate Tokens Job（自 jobs 下移 services，cron 註冊在 jobs/index）
 *
 * 定期驗證所有活躍的 Twitch Token 有效性
 * - 每日執行一次（建議在低流量時段）
 * - 標記失效的 Token
 * - 記錄驗證結果
 */

import { tokenValidationService } from "./token-validation.service";
import type { TokenStatusType } from "../types/db-values";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { armJobStuckWatchdog, DAILY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";

const JOB_STATUS_NAME = "validate-tokens";

// Job 配置
const JOB_NAME = "ValidateTokensJob";

interface JobResult {
  success: boolean;
  startTime: Date;
  endTime: Date;
  durationMs: number;
  stats: {
    total: number;
    valid: number;
    invalid: number;
    transient: number;
    errored: number;
  };
  errors: string[];
}

let lastRunResult: JobResult | null = null;
let currentRunPromise: Promise<JobResult> | null = null;

/**
 * 執行 Token 驗證任務
 */
export async function validateTokensJob(): Promise<JobResult> {
  if (currentRunPromise) {
    logger.warn(JOB_NAME, "任務已在執行中，回傳既有執行結果 Promise");
    return currentRunPromise;
  }

  currentRunPromise = executeValidateTokensJob();

  try {
    return await currentRunPromise;
  } finally {
    currentRunPromise = null;
  }
}

async function executeValidateTokensJob(): Promise<JobResult> {
  const startTime = new Date();
  logger.info(JOB_NAME, "開始執行 Token 驗證任務");
  // 卡住看門狗。currentRunPromise 卡住時後續 cron 與管理端
  // POST /validate-all 都等同一個 promise，health 又停在上次
  // success；到期記 failure 讓卡住看得見（不釋放守衛，需重啟）。
  const disarmWatchdog = armJobStuckWatchdog(JOB_STATUS_NAME, DAILY_JOB_STUCK_MS);

  try {
    // 驗證所有活躍的 Token
    const result = await tokenValidationService.validateAllActiveTokens();

    const endTime = new Date();
    const durationMs = endTime.getTime() - startTime.getTime();

    // transient（無法判定）與 errored（解密/DB 拋錯）算
    // failed；已判定失效（invalid-errored）是 job 的正常發現，算
    // notFound 不降級。errors 字串含 token id，不可傳入 job-status。
    // success 由 recordJobRun outcome 推導（只有 outcome ===
    // "success" 才 true），不再恆 true——全 errored／transient 時
    // admin 與 cron 不可看到假成功；partial 亦非完整成功。兩處共用
    // 同一判定，避免日後分歧。
    const errored = result.errored ?? 0;
    const failedCount = result.transient + errored;
    const outcome = recordJobRun(JOB_STATUS_NAME, {
      succeeded: result.valid,
      failed: failedCount,
      notFound: Math.max(0, result.invalid - errored),
      error:
        failedCount > 0
          ? Object.assign(new Error("token validation incomplete"), {
              code: "TOKEN_VALIDATION_INCOMPLETE",
            })
          : undefined,
    });

    const jobResult: JobResult = {
      success: outcome === "success",
      startTime,
      endTime,
      durationMs,
      stats: {
        total: result.total,
        valid: result.valid,
        invalid: result.invalid,
        transient: result.transient,
        errored,
      },
      errors: result.errors,
    };

    lastRunResult = jobResult;

    logger.info(
      JOB_NAME,
      `任務完成，耗時 ${durationMs}ms。有效: ${result.valid}, 無效: ${result.invalid}, 暫時性失敗: ${result.transient}`,
      { stats: jobResult.stats }
    );

    // 如果有大量失效的 Token，記錄警告
    // 分母排除暫時性失敗，否則網路一斷就會誤報失效率過高。
    if (result.invalid > 0) {
      const decisive = result.total - result.transient;
      const invalidRate = decisive > 0 ? (result.invalid / decisive) * 100 : 0;
      if (invalidRate > 10) {
        logger.warn(
          JOB_NAME,
          `Token 失效率過高: ${invalidRate.toFixed(1)}% (${result.invalid}/${decisive})`
        );
      }
    }

    return jobResult;
  } catch (error) {
    const endTime = new Date();
    const durationMs = endTime.getTime() - startTime.getTime();

    const jobResult: JobResult = {
      success: false,
      startTime,
      endTime,
      durationMs,
      stats: { total: 0, valid: 0, invalid: 0, transient: 0, errored: 0 },
      errors: [error instanceof Error ? error.message : "Unknown error"],
    };

    lastRunResult = jobResult;

    recordJobRun(JOB_STATUS_NAME, {
      succeeded: 0,
      failed: 1,
      error:
        error instanceof Error
          ? error
          : Object.assign(new Error("token validation failed"), {
              code: "TOKEN_VALIDATION_FAILED",
            }),
    });
    logger.error(JOB_NAME, "任務執行失敗", error);
    return jobResult;
  } finally {
    disarmWatchdog();
  }
}

/**
 * 獲取上次執行結果
 */
export function getLastRunResult(): JobResult | null {
  return lastRunResult;
}

/**
 * 獲取 Token 狀態統計
 */
export async function getTokenStatusStats(): Promise<Record<string, number>> {
  return tokenValidationService.getTokenStats();
}

/**
 * 手動觸發驗證特定 Token
 */
export async function validateSingleToken(tokenId: string): Promise<{
  isValid: boolean;
  status: TokenStatusType;
  message: string;
  notFound?: boolean;
}> {
  const result = await tokenValidationService.validateAndUpdateToken(tokenId);
  return omitUndefined<{
    isValid: boolean;
    status: TokenStatusType;
    message: string;
    notFound?: boolean;
  }>({
    isValid: result.isValid,
    status: result.status,
    message: result.message,
    notFound: result.notFound,
  });
}
