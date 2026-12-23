/**
 * Token Validation Service
 *
 * 負責驗證 Twitch Token 有效性並管理 Token 狀態
 * - 驗證 Token 是否有效
 * - 標記失效的 Token
 * - 嘗試刷新過期的 Token
 */

import { prisma } from "../db/prisma";
import axios from "axios";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import { decryptToken } from "../utils/crypto.utils";
import {
  refreshAndPersistToken,
  isRefreshTokenInvalidError,
} from "./token-refresh";

// Token 狀態常量
export const TokenStatus = {
  ACTIVE: "active",
  EXPIRED: "expired",
  REVOKED: "revoked",
  INVALID: "invalid",
} as const;

export type TokenStatusType = (typeof TokenStatus)[keyof typeof TokenStatus];

interface ValidationResult {
  isValid: boolean;
  status: TokenStatusType;
  message: string;
  shouldRetry: boolean;
  /**
   * 第 3 輪審查 H2：暫時性失敗（網路錯誤、5xx、429、其他非 401 回應）。
   * transient 結果不計入失敗次數、不改 DB 狀態；呼叫端在回傳前把 status
   * 改成 DB 現狀，避免管理員看到一個只是網路斷線的 token 被顯示為 invalid。
   * 只有 401 才是真正的驗證失敗。
   */
  transient: boolean;
  /** 第 6 輪審查 IR：token 列不存在，admin 路由據此回 404 */
  notFound?: boolean;
}

interface TwitchValidateResponse {
  client_id: string;
  login: string;
  scopes: string[];
  user_id: string;
  expires_in: number;
}

class TokenValidationService {
  private readonly TWITCH_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";
  private readonly MAX_FAILURE_COUNT = 3;
  private readonly TOKEN_SCAN_BATCH_SIZE = 200;
  private readonly DEFAULT_VALIDATION_CONCURRENCY =
    process.env.NODE_ENV === "production" ? 3 : 5;
  private readonly TOKEN_VALIDATION_DELAY_MS = Number.parseInt(
    process.env.TOKEN_VALIDATION_DELAY_MS || "100",
    10
  );
  private readonly TOKENS_NEEDING_REFRESH_LIMIT = Number.parseInt(
    process.env.TOKENS_NEEDING_REFRESH_LIMIT || "500",
    10
  );
  private readonly ACTIVE_TOKEN_TOUCH_INTERVAL_MS =
    Number.parseInt(process.env.ACTIVE_TOKEN_TOUCH_INTERVAL_HOURS || "72", 10) *
    60 *
    60 *
    1000;

  private getValidationConcurrencyLimit(): number {
    const parsed = Number.parseInt(process.env.TOKEN_VALIDATION_CONCURRENCY || "", 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    return this.DEFAULT_VALIDATION_CONCURRENCY;
  }

  private async validateBatchWithConcurrency(
    batch: Array<{
      id: string;
      ownerType: string;
    }>,
    onResult: (result: ValidationResult, token: { id: string; ownerType: string }) => void,
    onError: (errorMessage: string) => void
  ): Promise<void> {
    const workerCount = Math.max(1, Math.min(this.getValidationConcurrencyLimit(), batch.length));
    let nextIndex = 0;

    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const currentIndex = nextIndex;
        nextIndex += 1;

        if (currentIndex >= batch.length) {
          return;
        }

        const token = batch[currentIndex];

        try {
          const result = await this.validateAndUpdateToken(token.id);
          onResult(result, token);
        } catch (error) {
          onError(`Token ${token.id}: ${error instanceof Error ? error.message : "Unknown error"}`);
        }

        if (this.TOKEN_VALIDATION_DELAY_MS > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.TOKEN_VALIDATION_DELAY_MS));
        }
      }
    });

    await Promise.all(workers);
  }

  /**
   * 驗證單個 Token 是否有效
   */
  async validateToken(accessToken: string): Promise<ValidationResult> {
    try {
      const response = await axios.get(this.TWITCH_VALIDATE_URL, {
        headers: {
          Authorization: `OAuth ${accessToken}`,
        },
        validateStatus: (status) => status < 500, // 允許 401 等狀態碼，我們自行處理
        // 第 6 輪審查 BC：axios 預設無逾時，連線卡住會讓 validate-tokens
        // job 的 currentRunPromise 永遠不 resolve，後續排程全部停擺。
        timeout: 10_000,
      });

      if (response.status === 200) {
        const data: TwitchValidateResponse = response.data;
        logger.debug("Token Validation", `Token valid, expires in ${data.expires_in}s`);
        return {
          isValid: true,
          status: TokenStatus.ACTIVE,
          message: `Token valid, expires in ${data.expires_in} seconds`,
          shouldRetry: false,
          transient: false,
        };
      }

      // 處理錯誤狀態碼
      if (response.status === 401) {
        const errorBody = response.data || {};
        const message = errorBody.message || "Invalid access token";

        // 判斷是過期還是已撤銷。注意：Twitch 對過期和撤銷都回同一個
        // "invalid access token"，只看 401 分不出來；真正的判斷在
        // validateAndUpdateToken() 靠刷新結果做。
        if (message.toLowerCase().includes("expired")) {
          return {
            isValid: false,
            status: TokenStatus.EXPIRED,
            message: "Token has expired",
            shouldRetry: true, // 可嘗試刷新
            transient: false,
          };
        }

        return {
          isValid: false,
          status: TokenStatus.INVALID,
          message: message,
          shouldRetry: false,
          transient: false,
        };
      }

      // 其他錯誤（429、其他 4xx、5xx 雖被 validateStatus 放行才到這裡）：
      // 第 3 輪審查 H2：全部當暫時性失敗，不計入失敗次數。
      return {
        isValid: false,
        status: TokenStatus.INVALID,
        message: `Unexpected status code: ${response.status}`,
        shouldRetry: true,
        transient: true,
      };
    } catch (error) {
      // 第 6 輪審查 BC：絕不能把原始 AxiosError 丟給 logger。text 格式
      // 經 util.inspect 會印出 error.config.headers.Authorization，
      // 等於把解密後的 Twitch token 明文寫進 docker logs。只記安全欄位。
      logger.error("Token Validation", "Failed to validate token", {
        code: axios.isAxiosError(error) ? error.code : undefined,
        status: axios.isAxiosError(error) ? error.response?.status : undefined,
        message: error instanceof Error ? error.message : "Unknown error",
      });
      return {
        isValid: false,
        status: TokenStatus.INVALID,
        message: error instanceof Error ? error.message : "Unknown error",
        shouldRetry: true, // 網路錯誤可重試
        transient: true, // 第 3 輪審查 H2：網路錯誤不算驗證失敗
      };
    }
  }

  /**
   * 驗證並更新資料庫中的 Token 狀態
   */
  async validateAndUpdateToken(tokenId: string): Promise<ValidationResult> {
    const token = await prisma.twitchToken.findUnique({
      where: { id: tokenId },
    });

    if (!token) {
      return {
        isValid: false,
        status: TokenStatus.INVALID,
        message: "Token not found in database",
        shouldRetry: false,
        transient: false,
        notFound: true,
      };
    }

    // 解密 Token 後再驗證（資料庫儲存的是加密的 Token）
    const decryptedToken = decryptToken(token.accessToken);
    const result = await this.validateToken(decryptedToken);

    if (result.isValid) {
      const now = new Date();
      const shouldSkipUpdate =
        token.status === TokenStatus.ACTIVE &&
        token.failureCount === 0 &&
        token.lastValidatedAt !== null &&
        now.getTime() - token.lastValidatedAt.getTime() < this.ACTIVE_TOKEN_TOUCH_INTERVAL_MS;

      if (!shouldSkipUpdate) {
        // Token 有效，更新驗證時間並重置失敗計數
        await prisma.twitchToken.update({
          where: { id: tokenId },
          data: {
            status: TokenStatus.ACTIVE,
            lastValidatedAt: now,
            failureCount: 0,
          },
        });
      }
    } else if (result.transient) {
      // 第 3 輪審查 H2：暫時性失敗不計入失敗次數、不改狀態；回傳的 status
      // 改成 DB 現狀，避免管理員看到 invalid。
      logger.warn("Token Validation", `Token ${tokenId} validation transient failure`, {
        message: result.message,
      });
      return { ...result, status: token.status as TokenStatusType };
    } else if (token.refreshToken) {
      // 401：Twitch 對過期和撤銷回同一個 "invalid access token"，只看 401
      // 分不出來，先試 refresh，靠刷新結果決定狀態。
      try {
        await refreshAndPersistToken(token.id, token.refreshToken);
        return {
          isValid: true,
          status: TokenStatus.ACTIVE,
          message: "Token refreshed successfully",
          shouldRetry: false,
          transient: false,
        };
      } catch (refreshError) {
        if (isRefreshTokenInvalidError(refreshError)) {
          // refresh token 已死，使用者必須重新登入；failureCount 直接寫滿，
          // 讓 getTokensNeedingRefresh() 不會再撈到它。
          await prisma.twitchToken.updateMany({
            where: { id: tokenId },
            data: {
              status: TokenStatus.INVALID,
              failureCount: this.MAX_FAILURE_COUNT,
            },
          });
          logger.warn(
            "Token Validation",
            `Token ${tokenId} refresh token invalid, marked invalid`,
            { message: refreshError instanceof Error ? refreshError.message : "Unknown error" }
          );
          return {
            isValid: false,
            status: TokenStatus.INVALID,
            message: "Refresh token is invalid or expired",
            shouldRetry: false,
            transient: false,
          };
        }

        // 暫時性刷新失敗：DB 不動。
        logger.warn("Token Validation", `Token ${tokenId} refresh transient failure`, {
          message: refreshError instanceof Error ? refreshError.message : "Unknown error",
        });
        return {
          isValid: false,
          status: token.status as TokenStatusType,
          message: refreshError instanceof Error ? refreshError.message : "Unknown error",
          shouldRetry: true,
          transient: true,
        };
      }
    } else {
      // 401 且沒有 refreshToken：維持現況，連續失敗 3 次後寫入狀態。
      const newFailureCount = token.failureCount + 1;
      const newStatus = newFailureCount >= this.MAX_FAILURE_COUNT ? result.status : token.status;

      await prisma.twitchToken.update({
        where: { id: tokenId },
        data: {
          status: newStatus,
          failureCount: newFailureCount,
        },
      });

      logger.warn(
        "Token Validation",
        `Token ${tokenId} validation failed (${newFailureCount}/${this.MAX_FAILURE_COUNT})`,
        { status: newStatus, message: result.message }
      );
    }

    return result;
  }

  /**
   * 批量驗證所有活躍的 Token
   */
  async validateAllActiveTokens(): Promise<{
    total: number;
    valid: number;
    invalid: number;
    transient: number;
    errors: string[];
  }> {
    let valid = 0;
    let invalid = 0;
    let transient = 0;
    let total = 0;
    const errors: string[] = [];

    logger.info("Token Validation", "Validating active tokens in paged batches...");

    let cursorId: string | undefined;

    while (true) {
      const batch = await prisma.twitchToken.findMany({
        where: {
          status: TokenStatus.ACTIVE,
          // 第 6 輪審查 GY：keyset 分頁，游標列被刪（重新登入）不會回空提早結束
          ...(cursorId ? { id: { gt: cursorId } } : {}),
        },
        select: {
          id: true,
          ownerType: true,
          streamerId: true,
          viewerId: true,
        },
        orderBy: { id: "asc" },
        take: this.TOKEN_SCAN_BATCH_SIZE,
      });

      if (batch.length === 0) {
        break;
      }

      total += batch.length;

      await this.validateBatchWithConcurrency(
        batch,
        (result, token) => {
          if (result.isValid) {
            valid++;
          } else if (result.transient) {
            // 第 3 輪審查 H2：暫時性失敗不算 invalid。
            transient++;
            errors.push(`Token ${token.id} (${token.ownerType}): ${result.message} (transient)`);
          } else {
            invalid++;
            errors.push(`Token ${token.id} (${token.ownerType}): ${result.message}`);
          }

          if (errors.length > 200) {
            errors.splice(0, errors.length - 200);
          }
        },
        (errorMessage) => {
          invalid++;
          errors.push(errorMessage);

          if (errors.length > 200) {
            errors.splice(0, errors.length - 200);
          }
        }
      );

      cursorId = batch[batch.length - 1]?.id;
      if (batch.length < this.TOKEN_SCAN_BATCH_SIZE) {
        break;
      }
    }

    logger.info(
      "Token Validation",
      `Validation complete: ${valid} valid, ${invalid} invalid, ${transient} transient out of ${total}`
    );

    return {
      total,
      valid,
      invalid,
      transient,
      errors,
    };
  }

  /**
   * 一次性修復被誤標為 invalid 的 Token（第 3 輪審查 H2）。
   *
   * 正式環境裡已經被這個 bug 誤標成 invalid 的 token，排程不會自己恢復
   * （只掃 active）。由 admin 端點手動觸發：對有 refreshToken 的 invalid
   * token 逐筆試刷新，成功就改回 active。刷新失敗本來就是 INVALID，
   * 所以這樣做沒有風險。不要放進每日排程。
   */
  async recoverInvalidTokensWithRefresh(): Promise<{
    total: number;
    recovered: number;
    stillInvalid: number;
    skipped: number;
  }> {
    const tokens = await prisma.twitchToken.findMany({
      where: {
        status: TokenStatus.INVALID,
        refreshToken: { not: null },
      },
      select: { id: true, refreshToken: true },
      orderBy: { id: "asc" },
      take: this.TOKEN_SCAN_BATCH_SIZE,
    });

    let recovered = 0;
    let stillInvalid = 0;
    let skipped = 0;

    for (const token of tokens) {
      try {
        await refreshAndPersistToken(token.id, token.refreshToken as string);
        recovered++;
      } catch (error) {
        if (isRefreshTokenInvalidError(error)) {
          stillInvalid++;
        } else {
          skipped++;
        }
      }
    }

    logger.info(
      "Token Validation",
      `Recover invalid tokens: ${recovered} recovered, ${stillInvalid} still invalid, ${skipped} skipped out of ${tokens.length}`
    );

    return { total: tokens.length, recovered, stillInvalid, skipped };
  }

  /**
   * 標記 Token 為特定狀態
   */
  async markTokenStatus(tokenId: string, status: TokenStatusType, reason?: string): Promise<void> {
    await prisma.twitchToken.update({
      where: { id: tokenId },
      data: {
        status,
        failureCount: status === TokenStatus.ACTIVE ? 0 : undefined,
      },
    });

    logger.info("Token Validation", `Token ${tokenId} marked as ${status}`, {
      reason,
    });
  }

  /**
   * 通過 Twitch User ID 標記 Token 狀態
   */
  async markTokenStatusByTwitchUserId(
    twitchUserId: string,
    ownerType: "streamer" | "viewer",
    status: TokenStatusType,
    reason?: string
  ): Promise<void> {
    const whereClause =
      ownerType === "streamer"
        ? {
            ownerType: "streamer",
            streamer: { twitchUserId },
          }
        : {
            ownerType: "viewer",
            viewer: { twitchUserId },
          };

    const token = await prisma.twitchToken.findFirst({
      where: whereClause,
    });

    if (token) {
      await this.markTokenStatus(token.id, status, reason);
    } else {
      // 第 6 輪審查 DP：關聯改用 hashLogId 短 hash，不記 twitchUserId 明文
      logger.warn(
        "Token Validation",
        `No token found for ${ownerType} (user=${hashLogId(twitchUserId)})`
      );
    }
  }

  /**
   * 獲取需要刷新的 Token 列表
   */
  async getTokensNeedingRefresh(): Promise<
    Array<{
      id: string;
      ownerType: string;
      refreshToken: string;
      streamerId: string | null;
      viewerId: string | null;
    }>
  > {
    const refreshLimit =
      Number.isFinite(this.TOKENS_NEEDING_REFRESH_LIMIT) && this.TOKENS_NEEDING_REFRESH_LIMIT > 0
        ? this.TOKENS_NEEDING_REFRESH_LIMIT
        : 500;

    return prisma.twitchToken.findMany({
      where: {
        status: TokenStatus.EXPIRED,
        refreshToken: { not: null },
        failureCount: { lt: this.MAX_FAILURE_COUNT },
      },
      select: {
        id: true,
        ownerType: true,
        refreshToken: true,
        streamerId: true,
        viewerId: true,
      },
      orderBy: { updatedAt: "asc" },
      take: refreshLimit,
    }) as Promise<
      Array<{
        id: string;
        ownerType: string;
        refreshToken: string;
        streamerId: string | null;
        viewerId: string | null;
      }>
    >;
  }

  /**
   * 獲取 Token 狀態統計
   */
  async getTokenStats(): Promise<Record<string, number>> {
    const stats = await prisma.twitchToken.groupBy({
      by: ["status"],
      _count: { status: true },
    });

    return stats.reduce(
      (acc, stat) => {
        acc[stat.status] = stat._count.status;
        return acc;
      },
      {} as Record<string, number>
    );
  }
}

// 單例導出
export const tokenValidationService = new TokenValidationService();
