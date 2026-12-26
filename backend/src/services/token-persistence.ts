/**
 * Twitch token 刷新落庫與標 INVALID 的唯一實作。
 *
 * 落庫欄位統一：accessToken / refreshToken（有新值才寫，缺失不覆寫）/
 * expiresAt（expiresIn 缺失寫 null——舊到期時間屬於舊 access token）/
 * status=ACTIVE / failureCount=0 / lastValidatedAt=now。updatedAt 由
 * Prisma @updatedAt 自動維護。
 *
 * 跨路徑競態：世代認 refresh token「明文」集合，密文只當 CAS
 * 手段。Twitch 刷新後 refresh 是否沿用同值未查證（註解原寫「可能
 * 沿用」），設計須兩種都安全：沿用時任何路徑刷新都換密文（隨機
 * 初始化向量），以密文認世代會讓長駐 provider 常態過時、撤掉正在用的
 * access；輪替時舊值已死，舊路徑晚到的標 INVALID/persist 不可
 * 蓋掉別路徑剛刷好的列。寫入前先讀列：列消失 missing、手動
 * REVOKED revoked（機器判定可被刷新成功推翻，唯手動 REVOKED
 * 不可）、列上 refresh 明文不在呼叫端已知集合（或解不開）
 * superseded；其餘以剛讀到的密文 + status != REVOKED 做
 * updateMany CAS，count=0 重讀再判（上限 3 次，之後 superseded）。
 * reencrypt 只換密文明文不變，CAS 讀新密文照樣落庫。
 *
 * outcome 語意：applied 已寫入；missing/revoked 未寫入，persist
 * 先執行 onPairRevoking（helix 刪快取 client，必須在撤銷網路
 * 呼叫之前）再撤銷新 pair（同值過濾防誤撤現存列同值 refresh）；
 * superseded 未寫入也不撤銷——別路徑的 pair 正在用，撤了會打掉
 * 使用中的 access，沒存下的 pair 無外洩面，呼叫端可正常使用
 * 剛拿到的 access。標 INVALID 的 outcome 由呼叫端分類（見各
 * 呼叫端註解）。
 */

import { prisma } from "../db/prisma";
import { decryptToken, encryptToken } from "../utils/crypto.utils";
import { retryDatabaseOperation } from "../utils/db-retry";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { TokenStatus, type TokenStatusType } from "../types/db-values";
import {
  revokeRefreshedTokensAfterRowDeleted,
  type TokenOwnerRef,
} from "./twitch-token-revocation";

export interface RefreshedTokenData {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
}

export type TokenWriteOutcome = "applied" | "missing" | "revoked" | "superseded";

/** CAS 重讀上限：count=0 代表讀寫之間列被改，重讀重新分類。 */
const CAS_MAX_ATTEMPTS = 3;

interface CasTokenData {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: Date | null;
  status: TokenStatusType;
  failureCount?: number;
  lastValidatedAt?: Date;
}

interface CasWriteOptions {
  /** 本次寫入的 refresh 密文（persist 用）：retry 時列上已是此值
   *  代表上次其實已 commit（連線在 commit 後中斷），不再重寫。 */
  ownRefreshCipher?: string;
}

/**
 * 世代守衛寫入：knownRefreshTokens 為呼叫端已知（持有/失敗的）
 * refresh 明文集合，null 代表「列上無 refresh token」。
 */
async function casUpdateToken(
  tokenId: string,
  knownRefreshTokens: ReadonlySet<string | null>,
  data: CasTokenData,
  options: CasWriteOptions = {}
): Promise<TokenWriteOutcome> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const row = await prisma.twitchToken.findUnique({
      where: { id: tokenId },
      select: { status: true, refreshToken: true },
    });
    if (!row) {
      return "missing";
    }
    if (options.ownRefreshCipher && row.refreshToken === options.ownRefreshCipher) {
      // 上次已 commit：期間被手動 REVOKED 不翻回 ACTIVE，交呼叫端撤 pair
      return row.status === TokenStatus.REVOKED ? "revoked" : "applied";
    }
    if (row.status === TokenStatus.REVOKED) {
      return "revoked";
    }
    let currentPlain: string | null;
    if (row.refreshToken === null) {
      currentPlain = null;
    } else {
      try {
        currentPlain = decryptToken(row.refreshToken);
      } catch {
        // 解不開無法確認世代，保守不寫也不撤（呼叫端 access 仍可用）
        logger.warn("Token Persistence", `Token ${tokenId} refresh token 解密失敗，跳過寫入`);
        return "superseded";
      }
    }
    if (!knownRefreshTokens.has(currentPlain)) {
      return "superseded";
    }
    const updated = await prisma.twitchToken.updateMany({
      where: {
        id: tokenId,
        refreshToken: row.refreshToken,
        status: { not: TokenStatus.REVOKED },
      },
      data,
    });
    if (updated.count === 1) {
      return "applied";
    }
  }
  return "superseded";
}

export interface PersistRefreshedTokenOptions {
  /** 呼叫端已知 refresh 明文集合（必填，漏傳不可靜默變無條件寫入） */
  knownRefreshTokens: ReadonlySet<string | null>;
  /** missing/revoked 撤銷新 pair 前呼叫（如 helix 刪快取 client） */
  onPairRevoking?: () => void;
}

/**
 * 把刷新後的新 token 落庫。加密只算一次（retry 認 ownRefreshCipher
 * 辨識已 commit）；暫時性 DB 錯誤統一重試（原僅 chat 有 retry）。
 */
export async function persistRefreshedToken(
  tokenId: string,
  newTokenData: RefreshedTokenData,
  owner: TokenOwnerRef | null,
  options: PersistRefreshedTokenOptions
): Promise<TokenWriteOutcome> {
  const now = new Date();
  const encryptedAccess = encryptToken(newTokenData.accessToken);
  const encryptedRefresh = newTokenData.refreshToken
    ? encryptToken(newTokenData.refreshToken)
    : undefined;
  const outcome = await retryDatabaseOperation(() =>
    casUpdateToken(
      tokenId,
      options.knownRefreshTokens,
      omitUndefined<CasTokenData>({
        accessToken: encryptedAccess,
        refreshToken: encryptedRefresh,
        expiresAt:
          newTokenData.expiresIn != null
            ? new Date(now.getTime() + newTokenData.expiresIn * 1000)
            : null,
        status: TokenStatus.ACTIVE,
        failureCount: 0,
        lastValidatedAt: now,
      }),
      omitUndefined<CasWriteOptions>({ ownRefreshCipher: encryptedRefresh })
    )
  );

  if (outcome === "missing" || outcome === "revoked") {
    options.onPairRevoking?.();
    await revokeRefreshedTokensAfterRowDeleted(
      newTokenData.accessToken,
      newTokenData.refreshToken,
      owner
    );
  }

  return outcome;
}

/**
 * 標 INVALID（世代守衛版）：knownRefreshTokens 放失敗的那個
 * refresh 明文（provider 路徑放工廠集合）；failureCount 有給才寫
 * （validate/streamer 寫滿 3，chat/helix 不動驗證計數）。
 */
export async function markTokenInvalidIfCurrent(
  tokenId: string,
  knownRefreshTokens: ReadonlySet<string | null>,
  failureCount?: number
): Promise<TokenWriteOutcome> {
  return casUpdateToken(
    tokenId,
    knownRefreshTokens,
    omitUndefined<CasTokenData>({ status: TokenStatus.INVALID, failureCount })
  );
}
