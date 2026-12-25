/**
 * Shared Twitch token refresh helper (Round 3 review, stage P).
 *
 * Both the daily token-validation job and the streamer-settings channel API
 * need "refresh this token and persist the result". Previously each wrote
 * its own copy; the streamer-settings copy forgot `expiresAt`, so the chat
 * bot read a stale expiry from the DB. There is exactly one implementation
 * now, and it writes `expiresAt = now + expires_in`.
 *
 * Error semantics (from `TwitchOAuthClient.refreshAccessToken`):
 * - 400/401 from Twitch -> RefreshTokenInvalidError: the refresh token
 *   itself is dead, the user must re-authenticate.
 * - anything else -> "Failed to refresh access token": transient, the DB
 *   row must be left untouched.
 */
import { prisma } from "../db/prisma";
import { TwitchOAuthClient } from "../utils/twitch-oauth.client";
import { decryptToken, encryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";
import { RefreshTokenInvalidError } from "../utils/errors";
import {
  revokeRefreshedTokensAfterRowDeleted,
  type TokenOwnerRef,
} from "./twitch-token-revocation";
import { TokenStatus } from "../types/db-values";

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

  const updated = await prisma.twitchToken.updateMany({
    where: { id: tokenId },
    data: {
      accessToken: encryptToken(newTokenData.access_token),
      refreshToken: encryptToken(newTokenData.refresh_token),
      status: TokenStatus.ACTIVE,
      failureCount: 0,
      expiresAt: new Date(Date.now() + newTokenData.expires_in * 1000),
      updatedAt: new Date(),
    },
  });
  // 第 6 輪審查 GK：列已被登出/刪帳刪除，新 token 立即撤銷且不回傳使用
  if (updated.count === 0) {
    await revokeRefreshedTokensAfterRowDeleted(
      newTokenData.access_token,
      newTokenData.refresh_token,
      owner
    );
    throw new Error("Token row deleted during refresh; new token revoked");
  }

  logger.info("Token Refresh", `Token ${tokenId} refreshed successfully`);
  return { accessToken: newTokenData.access_token, expiresIn: newTokenData.expires_in };
}
