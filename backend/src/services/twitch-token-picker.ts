/**
 * Shared "pick a usable streamer token" helper (Round 3 review, stage P).
 *
 * The chat bot, the manual subscription sync and (previously) the game
 * search each picked a token with their own query; the chat bot's query
 * had no owner/status filter at all. One helper now, no scope filtering:
 * the scopes stored in the DB can be stale (tokens keep their old scopes
 * until the user re-logs in), and skipping a token on a stale scope list
 * is worse than trying it and moving on when auth fails.
 *
 * The full record is returned (including `expiresAt`, `updatedAt` and the
 * streamer's channels): the chat bot needs `expiresAt` for
 * `addUserForToken` (XY: obtainmentTimestamp pairs with remaining-seconds
 * expiresIn as Date.now(), not `updatedAt`) and the channels to auto-join
 * the owner's channel.
 */
import { prisma } from "../db/prisma";
import { AccountType, TokenStatus } from "../types/db-values";

export async function pickActiveStreamerToken(options: {
  /**
   * Pin the bot/sync to one streamer (e.g. TWITCH_CHAT_BOT_STREAMER_ID).
   * 第 6 輪審查 CI：必填。統一登入下每位登入者的 token 都是 ownerType "streamer"，
   * 不指定擁有者等於「任挑一位使用者的 token」，會冒用該使用者身分連 IRC。
   */
  streamerId: string | null | undefined;
  /** Token ids already tried and rejected in this round (auth failure). */
  excludeIds?: string[];
  /**
   * 第 6 輪審查 CI：僅限非 production 的開發便利（TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true）；
   * production 一律忽略，未指定擁有者直接回 null。
   */
  devAllowAnyOwner?: boolean;
}) {
  const { streamerId, excludeIds, devAllowAnyOwner } = options;

  // 第 6 輪審查 CI：未指定擁有者時不挑 token（除非非 production 且顯式開啟開發開關）。
  if (!streamerId && !(devAllowAnyOwner && process.env.NODE_ENV !== "production")) {
    return null;
  }

  return prisma.twitchToken.findFirst({
    where: {
      refreshToken: { not: null },
      ownerType: AccountType.STREAMER,
      status: TokenStatus.ACTIVE,
      ...(streamerId ? { streamerId } : {}),
      ...(excludeIds && excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
    },
    orderBy: { updatedAt: "desc" },
    include: {
      streamer: {
        include: {
          channels: true,
        },
      },
    },
  });
}
