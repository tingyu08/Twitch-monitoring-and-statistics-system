/**
 * Shared Twitch token refresh helper (Round 3 review, stage P).
 *
 * Both the daily token-validation job and the streamer-settings channel API
 * need "refresh this token and persist the result". 落庫欄位統一在
 * token-persistence.ts（WI/QUA-4：先前四份分歧，本檔註解卻說只有一份）；
 * Twurple provider 的 onRefresh 落庫走 twitch-auth-provider.ts 工廠，
 * 最終都進 persistRefreshedToken。
 *
 * Error semantics:
 * - owner 查詢失敗（AAO，含 LONG 逾時）：在呼叫 Twitch 前原樣拋出、
 *   不旋轉 refresh token。查詢與 persist 同表同池，查詢失敗時寫入
 *   多半也失敗，先旋轉只會讓新 pair 既沒存下也沒撤銷；四個呼叫端
 *   都把非 invalid 錯誤當暫時失敗，不會誤標 INVALID。查詢成功但
 *   列已消失（owner=null）維持續行，count=0 撤銷路徑照舊。
 * - 400/401 from Twitch -> RefreshTokenInvalidError: the refresh token
 *   itself is dead, the user must re-authenticate.
 * - anything else -> "Failed to refresh access token": transient, the DB
 *   row must be left untouched.
 */
import { prisma } from "../db/prisma";
import { TwitchOAuthClient } from "../utils/twitch-oauth.client";
import { decryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";
import { RefreshTokenInvalidError } from "../utils/errors";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import type { TokenOwnerRef } from "./twitch-token-revocation";
import { persistRefreshedToken } from "./token-persistence";

const twitchClient = new TwitchOAuthClient();

/** True when the error means the refresh token itself is dead. */
// 第 6 輪審查 VK（ERR-5）：以型別判斷，不再比對錯誤文案子字串。
export function isRefreshTokenInvalidError(error: unknown): boolean {
  return error instanceof RefreshTokenInvalidError;
}

/**
 * Refresh the token and persist the new pair.
 * @returns the new access token (decrypted) and its lifetime in seconds.
 * @throws the refresh error unchanged (see module docstring for semantics).
 */
export async function refreshAndPersistToken(
  tokenId: string,
  encryptedRefreshToken: string
): Promise<{ accessToken: string; expiresIn: number }> {
  const refreshToken = decryptToken(encryptedRefreshToken);
  // 第 6 輪審查 UZ：刷新前先記下擁有者，寫回 count=0（列被重新登入換掉）
  // 時才能查現存列濾同值再撤銷（owner=null 時撤銷端只撤 access）。
  // AAO：純讀包 LONG（與批次 job 共用尺寸、比照 AAF 首查與 chat ZE
  // 同表 PK 查詢；大於 lock_timeout 20 秒，等鎖時 DB 先回 55P03
  // 釋放連線，SHORT 只會反覆放棄占池連線），且查詢任何失敗都在
  // 呼叫 Twitch 前拋出、不吞成 owner=null 照樣旋轉（理由見檔頭）。
  const owner: TokenOwnerRef | null = await withTimeout(
    prisma.twitchToken.findUnique({
      where: { id: tokenId },
      select: { streamerId: true, viewerId: true },
    }),
    API_TIMEOUT_MS.LONG,
    "refreshAndPersistToken owner lookup timed out"
  );
  const newTokenData = await twitchClient.refreshAccessToken(refreshToken);

  const count = await persistRefreshedToken(
    tokenId,
    {
      accessToken: newTokenData.access_token,
      refreshToken: newTokenData.refresh_token,
      expiresIn: newTokenData.expires_in,
    },
    owner
  );
  // 第 6 輪審查 GK：列已被登出/刪帳刪除，新 token 已撤銷且不回傳使用
  if (count === 0) {
    throw new Error("Token row deleted during refresh; new token revoked");
  }

  logger.info("Token Refresh", `Token ${tokenId} refreshed successfully`);
  return { accessToken: newTokenData.access_token, expiresIn: newTokenData.expires_in };
}
