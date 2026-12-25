/**
 * Shared Twitch token refresh helper (Round 3 review, stage P).
 *
 * Both the daily token-validation job and the streamer-settings channel API
 * need "refresh this token and persist the result". 落庫欄位統一在
 * token-persistence.ts（WI/QUA-4：先前四份分歧，本檔註解卻說只有一份）；
 * Twurple provider 的 onRefresh 落庫走 twitch-auth-provider.ts 工廠，
 * 最終都進 persistRefreshedToken。
 *
 * Error semantics (from `TwitchOAuthClient.refreshAccessToken`):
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
  // 時才能查現存列濾同值再撤銷；查不到/失敗不擋刷新（owner=null 時
  // 撤銷端只撤 access）。
  let owner: TokenOwnerRef | null = null;
  try {
    owner = await prisma.twitchToken.findUnique({
      where: { id: tokenId },
      select: { streamerId: true, viewerId: true },
    });
  } catch {
    owner = null;
  }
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
