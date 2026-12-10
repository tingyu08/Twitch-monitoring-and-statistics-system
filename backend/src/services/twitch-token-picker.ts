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
 * streamer's channels): the chat bot needs `expiresAt`/`updatedAt` for
 * `addUserForToken` and the channels to auto-join the owner's channel.
 */
import { prisma } from "../db/prisma";

export async function pickActiveStreamerToken(options: {
  /** Pin the bot/sync to one streamer (e.g. TWITCH_CHAT_BOT_STREAMER_ID). */
  streamerId?: string;
  /** Token ids already tried and rejected in this round (auth failure). */
  excludeIds?: string[];
}) {
  const { streamerId, excludeIds } = options;

  return prisma.twitchToken.findFirst({
    where: {
      refreshToken: { not: null },
      ownerType: "streamer",
      status: "active",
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
