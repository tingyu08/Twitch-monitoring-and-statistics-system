import { prisma } from "../../db/prisma";
import type { JWTPayload } from "../../utils/jwt.utils";

/**
 * 第 6 輪審查 ZY：GET /me 的顯示資料解析自 auth.routes 移入 service
 * （ARC-1：routes 只做 HTTP 層）。查詢順序與次數不變：streamer 與
 * channel 兩查詢 Promise.all 並行；呼叫端仍須在 profile 完成後才查
 * consent snapshot / 預熱（XA，見 auth.routes getMeHandler）。
 *
 * 輸入用 Pick<JWTPayload> 而非全選填介面：漏傳 twitchUserId 必須編譯
 * 失敗，否則會靜默回 JWT 舊 channelUrl（比照 ZS key 必填）。
 */
export async function resolveMeProfile(
  user:
    | Pick<JWTPayload, "streamerId" | "twitchUserId" | "displayName" | "avatarUrl" | "channelUrl">
    | undefined
) {
  let displayName = user?.displayName;
  let avatarUrl = user?.avatarUrl;
  let channelUrl = user?.channelUrl;

  // US：displayName/avatarUrl/channelUrl 是登入時寫進 JWT 的快取副本，
  // refresh 又把舊 claims 原樣重簽延 7 天，改名/換頭像後永不過期。
  // 比照 consentedAt 以 DB 為準；查無 streamer 列才退回 JWT 值。
  // channelUrl 由 channels.channelName 組（改名同步只更新 channelName，
  // channelUrl 欄位本身也會是舊值）。
  if (user?.streamerId) {
    const [streamerRecord, ownChannel] = await Promise.all([
      prisma.streamer.findUnique({
        where: { id: user.streamerId },
        select: { displayName: true, avatarUrl: true },
      }),
      user.twitchUserId
        ? prisma.channel.findFirst({
            where: { streamerId: user.streamerId, twitchChannelId: user.twitchUserId },
            select: { channelName: true },
          })
        : Promise.resolve(null),
    ]);
    if (streamerRecord) {
      displayName = streamerRecord.displayName;
      avatarUrl = streamerRecord.avatarUrl ?? "";
    }
    if (ownChannel) {
      channelUrl = `https://www.twitch.tv/${ownChannel.channelName}`;
    }
  }

  return { displayName, avatarUrl, channelUrl };
}
