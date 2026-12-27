/**
 * Token Validation Service
 *
 * 負責驗證 Twitch Token 有效性並管理 Token 狀態
 * - 驗證 Token 是否有效
 * - 標記失效的 Token
 * - 嘗試刷新過期的 Token
 */

import { prisma } from "../db/prisma";
import { readEnv } from "../config/env-schema";
import axios from "axios";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import type { Prisma } from "@prisma/client";
import { decryptToken, isCiphertextKeyKnown } from "../utils/crypto.utils";
import { refreshAndPersistToken, isRefreshTokenInvalidError } from "./token-refresh";
import { markTokenInvalidIfCurrent } from "./token-persistence";
import { TokenRevokedError } from "../utils/errors";
import { TokenStatus, isTokenStatus, type TokenStatusType } from "../types/db-values";
import { API_TIMEOUT_MS, TimeoutError, withTimeout } from "../utils/timeout.utils";
import { isInfrastructureError } from "../utils/db-errors";
import { getRecordField } from "../utils/request-values";

// Token 狀態常量集中於 types/db-values，此處 re-export 保持既有匯入不變
export { TokenStatus, type TokenStatusType };

interface ValidationResult {
  isValid: boolean;
  status: TokenStatusType;
  message: string;
  shouldRetry: boolean;
  /**
   *暫時性失敗（網路錯誤、5xx、429、其他非 401 回應）。
   * transient 結果不計入失敗次數、不改 DB 狀態；呼叫端在回傳前把 status
   * 改成 DB 現狀，避免管理員看到一個只是網路斷線的 token 被顯示為 invalid。
   * 只有 401 才是真正的驗證失敗。
   */
  transient: boolean;
  /** token 列不存在，admin 路由據此回 404 */
  notFound?: boolean;
  /**
   * 該列密文損壞（金鑰指紋是自己的、內容卻解不開）且已標
   * INVALID。批次同時計 errored，讓 job 那一輪降級留下警訊；
   * 列已標失效，下一輪不再掃到，不會每天重複降級。
   */
  decryptFailed?: boolean;
}

// validate 回應只用到 expires_in（訊息文字）。以 unknown 窄化
// 取值，不做整包 schema parse——200 但形狀異常時仍回 ACTIVE，parse
// throw 進 catch 會把有效 token 誤判成暫時失敗。
function readExpiresIn(data: unknown): number | undefined {
  const value = getRecordField(data, "expires_in");
  return typeof value === "number" ? value : undefined;
}

/**
 * 暫時性失敗回傳 DB 現狀 status。DB 值不在四值內（舊資料/
 * 約束未建）時記 error 並回 INVALID 顯示，但呼叫端維持 transient
 * 且不寫 DB——不可把網路錯誤誤報成 token 已死。
 */
function currentTokenStatus(tokenId: string, status: string): TokenStatusType {
  if (isTokenStatus(status)) return status;
  logger.error("Token Validation", `Token ${tokenId} DB status 非法值，顯示為 invalid`, {
    status,
  });
  return TokenStatus.INVALID;
}

class TokenValidationService {
  private readonly TWITCH_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";
  private readonly MAX_FAILURE_COUNT = 3;
  private readonly TOKEN_SCAN_BATCH_SIZE = 200;
  private readonly DEFAULT_VALIDATION_CONCURRENCY = process.env.NODE_ENV === "production" ? 3 : 5;
  private readonly TOKEN_VALIDATION_DELAY_MS = readEnv("TOKEN_VALIDATION_DELAY_MS");
  private readonly TOKENS_NEEDING_REFRESH_LIMIT = readEnv("TOKENS_NEEDING_REFRESH_LIMIT");
  private readonly ACTIVE_TOKEN_TOUCH_INTERVAL_MS =
    readEnv("ACTIVE_TOKEN_TOUCH_INTERVAL_HOURS") * 60 * 60 * 1000;
  // recover-invalid 防重入守衛（見 recoverInvalidTokensWithRefresh）
  private currentRecoverPromise: Promise<{
    total: number;
    recovered: number;
    stillInvalid: number;
    skipped: number;
  }> | null = null;
  private recoverStartedAt: Date | null = null;

  private getValidationConcurrencyLimit(): number {
    // 每次呼叫讀的時機不變；未設/非法回 undefined，套 prod/dev 預設。
    return readEnv("TOKEN_VALIDATION_CONCURRENCY") ?? this.DEFAULT_VALIDATION_CONCURRENCY;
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
    // 首查逾時（TimeoutError）代表 DB 語句被放棄但仍占池連線，
    // 逐筆 catch 繼續會讓每個 worker 反覆放棄查詢吃光池子（比照
    // auto-join 遇 TimeoutError 中止整輪），且全卡時 job 會以
    // success:true 結束假裝完成。改設旗標停拿新 token、等其他
    // worker 收尾後才拋出——不可在 worker 內直接 rethrow，否則
    // Promise.all 立刻 reject 釋放 currentRunPromise，其他 worker
    // 還在背景寫入與新輪重疊。能逸出 validateAndUpdateToken 的
    // TimeoutError 有首查包裝、 refresh owner 查詢與
    // refresh flight 120 秒上限（refresh
    // catch 對 TimeoutError rethrow，其餘 refresh 錯誤仍吞成
    // transient）；55P03／池逾時／解密錯誤不留被放棄連線，照舊
    // 計 errored 繼續。代價：單一死連線中止當天驗證，health 記
    // failure、管理員可手動重跑。
    let dbTimeout: TimeoutError | undefined;

    const workers = Array.from({ length: workerCount }, async () => {
      while (!dbTimeout) {
        const currentIndex = nextIndex;
        nextIndex += 1;

        if (currentIndex >= batch.length) {
          return;
        }

        const token = batch[currentIndex];
        if (!token) return;

        try {
          const result = await this.validateAndUpdateToken(token.id);
          onResult(result, token);
        } catch (error) {
          if (error instanceof TimeoutError) {
            dbTimeout ??= error;
            return;
          }
          onError(`Token ${token.id}: ${error instanceof Error ? error.message : "Unknown error"}`);
        }

        if (this.TOKEN_VALIDATION_DELAY_MS > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.TOKEN_VALIDATION_DELAY_MS));
        }
      }
    });

    await Promise.all(workers);
    if (dbTimeout) {
      throw dbTimeout;
    }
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
        // axios 預設無逾時，連線卡住會讓 validate-tokens
        // job 的 currentRunPromise 永遠不 resolve，後續排程全部停擺。
        timeout: 10_000,
      });

      if (response.status === 200) {
        const expiresIn = readExpiresIn(response.data);
        logger.debug("Token Validation", `Token valid, expires in ${expiresIn}s`);
        return {
          isValid: true,
          status: TokenStatus.ACTIVE,
          message: `Token valid, expires in ${expiresIn} seconds`,
          shouldRetry: false,
          transient: false,
        };
      }

      // 處理錯誤狀態碼
      if (response.status === 401) {
        // message 非字串時用預設訊息判 INVALID（舊寫法對非字串呼叫
        // toLowerCase 會 TypeError 進 catch 變 transient；401 本身已是
        // 真正的驗證失敗，改判 INVALID 是刻意的行為修正）。
        const rawMessage: unknown = getRecordField(response.data, "message");
        const message =
          typeof rawMessage === "string" && rawMessage ? rawMessage : "Invalid access token";

        // 不以 message 文案分過期/撤銷：Twitch 對兩者都回同一個
        // "invalid access token"，只看 401 分不出來；真正的判斷在
        // validateAndUpdateToken() 靠刷新結果做（有 refreshToken
        // 一律先刷新）。無 refreshToken 時一律 INVALID，message
        // 保留 Twitch 原文供判讀。
        return {
          isValid: false,
          status: TokenStatus.INVALID,
          message: message,
          shouldRetry: false,
          transient: false,
        };
      }

      // 其他錯誤（429、其他 4xx、5xx 雖被 validateStatus 放行才到這裡）：
      // 全部當暫時性失敗，不計入失敗次數。
      return {
        isValid: false,
        status: TokenStatus.INVALID,
        message: `Unexpected status code: ${response.status}`,
        shouldRetry: true,
        transient: true,
      };
    } catch (error) {
      // 絕不能把原始 AxiosError 丟給 logger。text 格式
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
        transient: true, // 網路錯誤不算驗證失敗
      };
    }
  }

  /**
   * 密文損壞的列標 INVALID。CAS 帶讀到的 access/refresh 密文
   * 與非 REVOKED，期間被刷新換 pair 或手動撤銷都不蓋；
   * count=0 回 transient 下輪重判。failureCount 寫滿，
   * needs-refresh 不再撈它。世代守衛的標記函式靠 refresh
   * 明文比對，解不開的列標不了，故此處以密文 CAS 直接標。
   */
  private async markDecryptFailedToken(token: {
    id: string;
    accessToken: string;
    refreshToken: string | null;
  }): Promise<ValidationResult> {
    const updated = await prisma.twitchToken.updateMany({
      where: {
        id: token.id,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        status: { not: TokenStatus.REVOKED },
      },
      data: { status: TokenStatus.INVALID, failureCount: this.MAX_FAILURE_COUNT },
    });
    if (updated.count === 0) {
      return {
        isValid: false,
        status: TokenStatus.INVALID,
        message: "Token superseded before decrypt-failure marking",
        shouldRetry: true,
        transient: true,
      };
    }
    logger.warn("Token Validation", `Token ${token.id} cannot be decrypted, marked invalid`);
    return {
      isValid: false,
      status: TokenStatus.INVALID,
      message: "Token cannot be decrypted",
      shouldRetry: false,
      transient: false,
      decryptFailed: true,
    };
  }

  /**
   * 解密失敗先分類，不可一律標失效：金鑰指紋是現行/前任
   * 金鑰卻解不開是該列損壞，標 INVALID 自癒；指紋不符或
   * 無前綴舊格式是金鑰設定問題（缺前任金鑰或金鑰設錯），
   * 維持拋錯讓批次每天計 errored 告警，修好金鑰即恢復，
   * 標了反而全體救不回。refresh 解不開時即使 access 還
   * 有效也標（access 過期後必然死，不標只會每天 transient
   * 永不收斂）；access 解不開但 refresh 正常時回 accessPlain
   * null，呼叫端落入 refresh 分支自癒重寫 access。
   */
  private async decryptForValidation(token: {
    id: string;
    accessToken: string;
    refreshToken: string | null;
  }): Promise<{ accessPlain: string | null } | { earlyResult: ValidationResult }> {
    if (token.refreshToken) {
      try {
        decryptToken(token.refreshToken);
      } catch (error) {
        if (!isCiphertextKeyKnown(token.refreshToken)) throw error;
        return { earlyResult: await this.markDecryptFailedToken(token) };
      }
    }
    try {
      return { accessPlain: decryptToken(token.accessToken) };
    } catch (error) {
      if (token.refreshToken) return { accessPlain: null };
      if (!isCiphertextKeyKnown(token.accessToken)) throw error;
      return { earlyResult: await this.markDecryptFailedToken(token) };
    }
  }

  /**
   * access 已失效（401 或解不開）時試 refresh，靠刷新結果
   * 決定狀態：Twitch 對過期和撤銷回同一個 "invalid access
   * token"，只看 401 分不出來。
   */
  private async refreshAfterInvalidAccess(token: {
    id: string;
    status: string;
    refreshToken: string;
  }): Promise<ValidationResult> {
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
      // owner 查詢逾時（被放棄連線仍占池）不可吞成 transient
      // 讓批次逐筆繼續放棄；rethrow 由批次旗標中止整批，單顆
      // admin validate 回 500。非逾時 DB 錯誤照舊 transient。
      // flight 120 秒上限同屬 TimeoutError、同路中止。
      if (refreshError instanceof TimeoutError) {
        throw refreshError;
      }
      // 刷新期間被手動 REVOKED，回 revoked 非 transient，
      // job 不誤計 failed/partial。
      if (refreshError instanceof TokenRevokedError) {
        return {
          isValid: false,
          status: TokenStatus.REVOKED,
          message: "Token has been revoked",
          shouldRetry: false,
          transient: false,
        };
      }
      if (isRefreshTokenInvalidError(refreshError)) {
        // refresh token 已死，使用者必須重新登入；failureCount 直接寫滿，
        // 讓 getTokensNeedingRefresh() 不會再撈到它。世代守衛
        // 標記，別路徑已換新 pair（superseded）不標、回 transient
        // 讓 job 不誤計 invalid；期間被 REVOKED 回 revoked。
        const outcome = await markTokenInvalidIfCurrent(
          token.id,
          new Set([decryptToken(token.refreshToken)]),
          this.MAX_FAILURE_COUNT
        );
        if (outcome === "superseded") {
          return {
            isValid: false,
            status: currentTokenStatus(token.id, token.status),
            message: "Token superseded by a concurrent refresh",
            shouldRetry: true,
            transient: true,
          };
        }
        if (outcome === "revoked") {
          return {
            isValid: false,
            status: TokenStatus.REVOKED,
            message: "Token has been revoked",
            shouldRetry: false,
            transient: false,
          };
        }
        logger.warn("Token Validation", `Token ${token.id} refresh token invalid, marked invalid`, {
          message: refreshError instanceof Error ? refreshError.message : "Unknown error",
        });
        return {
          isValid: false,
          status: TokenStatus.INVALID,
          message: "Refresh token is invalid or expired",
          shouldRetry: false,
          transient: false,
        };
      }

      // 暫時性刷新失敗：DB 不動。
      logger.warn("Token Validation", `Token ${token.id} refresh transient failure`, {
        message: refreshError instanceof Error ? refreshError.message : "Unknown error",
      });
      return {
        isValid: false,
        status: currentTokenStatus(token.id, token.status),
        message: refreshError instanceof Error ? refreshError.message : "Unknown error",
        shouldRetry: true,
        transient: true,
      };
    }
  }

  /**
   * 驗證並更新資料庫中的 Token 狀態
   */
  async validateAndUpdateToken(tokenId: string): Promise<ValidationResult> {
    // 首查純讀包 LONG（非 SHORT）——本方法與批次 job 共用，
    // stats 用 SHORT 的前提是與 job 無共用尺寸；SHORT 在表級
    // 鎖等待時每 worker 約 5 秒放棄一條、連線要到 lock_timeout
    // 20 秒才釋放，3 workers 可占滿池 10 條。LONG 大於
    // lock_timeout，等鎖時 DB 先回 55P03 釋放連線（同表主鍵查詢
    // isTokenActive 等既有 LONG 先例）。單顆 admin 逾時 throw 回
    // 500，不假裝 notFound／invalid；批次由
    // validateBatchWithConcurrency 旗標中止整批。
    const token = await withTimeout(
      prisma.twitchToken.findUnique({
        where: { id: tokenId },
      }),
      API_TIMEOUT_MS.LONG,
      "validateAndUpdateToken token lookup timed out"
    );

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

    // 讀到手動 REVOKED 直接回報，不打 Twitch、不刷新、不寫入
    // ——access 還有效或 refresh 還能換都不復活手動狀態；失敗計數
    // 路徑同理不可把 REVOKED 寫成 INVALID。
    if (token.status === TokenStatus.REVOKED) {
      return {
        isValid: false,
        status: TokenStatus.REVOKED,
        message: "Token has been revoked",
        shouldRetry: false,
        transient: false,
      };
    }

    const decrypted = await this.decryptForValidation(token);
    if ("earlyResult" in decrypted) return decrypted.earlyResult;
    const result: ValidationResult =
      decrypted.accessPlain !== null
        ? await this.validateToken(decrypted.accessPlain)
        : {
            isValid: false,
            status: TokenStatus.INVALID,
            message: "Access token cannot be decrypted",
            shouldRetry: false,
            transient: false,
          };

    if (result.isValid) {
      const now = new Date();
      const shouldSkipUpdate =
        token.status === TokenStatus.ACTIVE &&
        token.failureCount === 0 &&
        token.lastValidatedAt !== null &&
        now.getTime() - token.lastValidatedAt.getTime() < this.ACTIVE_TOKEN_TOUCH_INTERVAL_MS;

      if (!shouldSkipUpdate) {
        // Token 有效，更新驗證時間並重置失敗計數。CAS 帶讀到的
        // access 密文與 status，驗證期間被手動 REVOKED、標 INVALID
        // 或別路徑刷新換 pair 都不蓋；count=0 不重讀，回傳 result
        // 不變（job 統計可能與 DB 差一顆，接受）。
        await prisma.twitchToken.updateMany({
          where: { id: tokenId, accessToken: token.accessToken, status: token.status },
          data: {
            status: TokenStatus.ACTIVE,
            lastValidatedAt: now,
            failureCount: 0,
          },
        });
      }
    } else if (result.transient) {
      // 暫時性失敗不計入失敗次數、不改狀態；回傳的 status
      // 改成 DB 現狀，避免管理員看到 invalid。
      logger.warn("Token Validation", `Token ${tokenId} validation transient failure`, {
        message: result.message,
      });
      return { ...result, status: currentTokenStatus(tokenId, token.status) };
    } else if (token.refreshToken) {
      return this.refreshAfterInvalidAccess({ ...token, refreshToken: token.refreshToken });
    } else {
      // 401 且沒有 refreshToken：維持現況，連續失敗 3 次後寫入狀態。
      const newFailureCount = token.failureCount + 1;
      const newStatus = newFailureCount >= this.MAX_FAILURE_COUNT ? result.status : token.status;

      // CAS 帶讀到的 access 密文/status/failureCount，並行
      // 計數不遺失、不蓋 REVOKED 或別路徑新 pair；count=0 不重讀。
      await prisma.twitchToken.updateMany({
        where: {
          id: tokenId,
          accessToken: token.accessToken,
          status: token.status,
          failureCount: token.failureCount,
        },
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
    /** validateAndUpdateToken 拋錯（金鑰問題/DB 等）與密文
     *  損壞已標失效的筆數；這些也計入 invalid（既有語意不變），
     *  但呼叫端須與「已判定失效」區分，否則金鑰設錯會被
     *  job-status 記成成功。 */
    errored: number;
    errors: string[];
  }> {
    let valid = 0;
    let invalid = 0;
    let transient = 0;
    let errored = 0;
    let total = 0;
    const errors: string[] = [];

    logger.info("Token Validation", "Validating active tokens in paged batches...");

    let cursorId: string | undefined;

    while (true) {
      // 分頁純讀單獨包 LONG（整體含逐筆寫入不包外層）。無前端
      // latency 壓力，誤逾時代價是整批每日 job 失敗，遠大於 admin
      // 查詢重試；比照 sync-user-follows 同表分頁 LONG。throw 冒泡
      // job catch 記 failure 並釋放 currentRunPromise，不再卡住
      // 永不結束；已完成批次寫入保留、下次重掃（touch interval
      // skip 近期已驗證）。第 2 頁以後 throw 時前頁 worker 已收尾。
      const batch = await withTimeout(
        prisma.twitchToken.findMany({
          where: {
            status: TokenStatus.ACTIVE,
            // keyset 分頁，游標列被刪（重新登入）不會回空提早結束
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
        }),
        API_TIMEOUT_MS.LONG,
        "validateAllActiveTokens page lookup timed out"
      );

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
            // 暫時性失敗不算 invalid。
            transient++;
            errors.push(`Token ${token.id} (${token.ownerType}): ${result.message} (transient)`);
          } else {
            invalid++;
            // 密文損壞已標失效，但同時計 errored 讓 job 這一輪
            // 降級留下警訊（列已失效，下一輪不再掃到）。
            if (result.decryptFailed) errored++;
            errors.push(`Token ${token.id} (${token.ownerType}): ${result.message}`);
          }

          if (errors.length > 200) {
            errors.splice(0, errors.length - 200);
          }
        },
        (errorMessage) => {
          invalid++;
          errored++;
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
      errored,
      errors,
    };
  }

  /**
   * 一次性修復被誤標為 invalid 的 Token。
   *
   * 正式環境裡已經被這個 bug 誤標成 invalid 的 token，排程不會自己恢復
   * （只掃 active）。由 admin 端點手動觸發：對有 refreshToken 的 invalid
   * token 逐筆試刷新，成功就改回 active。不要放進每日排程。
   * 防重入：進行中第二次呼叫回傳同一輪 promise（比照
   * validateTokensJob dedupe）——最多 200 顆循序刷新易超過反向代理
   * 逾時，管理員重按應接回同一輪拿結果，而非兩輪重複刷新同一批、
   * 統計失真、多占連線。單機程序內守衛，多實例不防。
   */
  async recoverInvalidTokensWithRefresh(): Promise<{
    total: number;
    recovered: number;
    stillInvalid: number;
    skipped: number;
  }> {
    if (this.currentRecoverPromise) {
      logger.warn("Token Validation", "Recover invalid tokens already running, joining", {
        startedAt: this.recoverStartedAt?.toISOString(),
      });
      return this.currentRecoverPromise;
    }
    // 同步設定守衛（第一個 await 前），同 tick 連呼也擋得住。
    this.recoverStartedAt = new Date();
    const promise = this.executeRecoverInvalidTokensWithRefresh();
    this.currentRecoverPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.currentRecoverPromise === promise) {
        this.currentRecoverPromise = null;
        this.recoverStartedAt = null;
      }
    }
  }

  private async executeRecoverInvalidTokensWithRefresh(): Promise<{
    total: number;
    recovered: number;
    stillInvalid: number;
    skipped: number;
  }> {
    // 開頭純讀包 SHORT（整體含逐筆 refresh 寫入不包外層）。
    // admin 手動單次查詢、不在迴圈內、此查詢逾時 throw 時尚無任何
    // 寫入，路由回 500 重試安全，比照 needs-refresh SHORT，不必
    // 比照 validate-all 分頁 LONG。
    const tokens = await withTimeout(
      prisma.twitchToken.findMany({
        where: {
          status: TokenStatus.INVALID,
          refreshToken: { not: null },
        },
        select: { id: true, refreshToken: true },
        orderBy: { id: "asc" },
        take: this.TOKEN_SCAN_BATCH_SIZE,
      }),
      API_TIMEOUT_MS.SHORT,
      "recoverInvalidTokensWithRefresh lookup timed out"
    );

    let recovered = 0;
    let stillInvalid = 0;
    let skipped = 0;

    for (const token of tokens) {
      try {
        await refreshAndPersistToken(token.id, token.refreshToken as string);
        recovered++;
      } catch (error) {
        // 逾時（被放棄連線仍占池）或基礎設施 DB 錯誤（鎖表
        // 55P03／池逾時等）中止整輪，不逐筆 skipped 繼續——鎖表時
        // 200 顆各等 20 秒超過一小時，persist 失敗續跑還可能再
        // 丟一組已旋轉 pair。已 recovered 的列不會再被撈到，重跑
        // 安全；統計隨 throw 遺失，先記 log。Twitch 端失敗是無
        // code 的一般 Error，照舊 skipped 續跑。
        if (error instanceof TimeoutError || isInfrastructureError(error)) {
          logger.error("Token Validation", "Recover invalid tokens aborted", {
            processed: recovered + stillInvalid + skipped,
            total: tokens.length,
            recovered,
            stillInvalid,
            skipped,
            message: error instanceof Error ? error.message : "Unknown error",
          });
          throw error;
        }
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
    // 刻意不包外層逾時。withTimeout 不取消語句，被放棄的
    // update 之後仍可能 commit；此處值由管理員指定，晚到的
    // active 可能蓋掉後來設的 revoked（「重試冪等」只在同 status
    // 下成立），且 reason 只在 update 成功後寫 log、不存 DB，晚到
    // 生效會缺稽核紀錄。與 twitch-chat markTokenInvalid 包 LONG
    // 不同：那支卡住擋 initializing 且固定寫 INVALID、晚到無害；
    // 與 checkLogout LONG 也不同：那是寫入前的讀取，放棄保證無
    // 副作用。等鎖由 lock_timeout 20 秒封頂回 55P03；語句執行
    // 由主池 statement_timeout 預設 60 秒封頂（見
    // pool-config；env 設 0 且 role 無預設或網路停滯時未生效），
    // 晚到窗口有界但仍存在，故仍不包 app 逾時；若要更短上限
    // 應在交易內 SET LOCAL statement_timeout 讓 DB 真的取消。
    // validateAndUpdateToken 內三處寫入同理不動，
    // validate 路徑不宣稱完全有界（refresh owner 純讀已
    // 包 LONG 且失敗在旋轉前拋出）。
    await prisma.twitchToken.update({
      where: { id: tokenId },
      data: omitUndefined<Prisma.TwitchTokenUpdateInput>({
        status,
        failureCount: status === TokenStatus.ACTIVE ? 0 : undefined,
      }),
    });

    logger.info("Token Validation", `Token ${tokenId} marked as ${status}`, {
      reason,
    });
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

    // 唯一呼叫端是 admin GET /needs-refresh（cron 不呼叫），
    // SHORT 有界逾時；twitch_tokens 有 @@index([status]) 且約一個
    // 帳號一列，不需放大。throw 由路由既有 catch 回 500，不回空
    // 清單假裝無 token 需刷新。
    return withTimeout(
      prisma.twitchToken.findMany({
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
      }),
      API_TIMEOUT_MS.SHORT,
      "getTokensNeedingRefresh timed out"
    ) as Promise<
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
    // 唯一呼叫端是 admin GET /stats（經 getTokenStatusStats
    // 委派；cron validateTokensJob 不呼叫本方法，與 job 無共用
    // 尺寸問題），SHORT 有界逾時——@@index([status]) 且約一個
    // 帳號一列，groupBy 不需放大。throw 由路由既有 catch 回
    // 500，不回空統計假裝健康。
    const stats = await withTimeout(
      prisma.twitchToken.groupBy({
        by: ["status"],
        _count: { status: true },
      }),
      API_TIMEOUT_MS.SHORT,
      "getTokenStats timed out"
    );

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
