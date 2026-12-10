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
 * - 400/401 from Twitch -> "Refresh token is invalid or expired...": the
 *   refresh token itself is dead, the user must re-authenticate.
 * - anything else -> "Failed to refresh access token": transient, the DB
 *   row must be left untouched.
 */
import { prisma } from "../db/prisma";
import { TwitchOAuthClient } from "../modules/auth/twitch-oauth.client";
import { decryptToken, encryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";

const twitchClient = new TwitchOAuthClient();

/** True when the error means the refresh token itself is dead. */
export function isRefreshTokenInvalidError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("Refresh token is invalid or expired")
  );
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
  const newTokenData = await twitchClient.refreshAccessToken(refreshToken);

  await prisma.twitchToken.update({
    where: { id: tokenId },
    data: {
      accessToken: encryptToken(newTokenData.access_token),
      refreshToken: encryptToken(newTokenData.refresh_token),
      status: "active",
      failureCount: 0,
      expiresAt: new Date(Date.now() + newTokenData.expires_in * 1000),
      updatedAt: new Date(),
    },
  });

  logger.info("Token Refresh", `Token ${tokenId} refreshed successfully`);
  return { accessToken: newTokenData.access_token, expiresIn: newTokenData.expires_in };
}
