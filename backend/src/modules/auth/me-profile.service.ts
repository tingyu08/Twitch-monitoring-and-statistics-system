import { prisma } from "../../db/prisma";
import type { JWTPayload } from "../../utils/jwt.utils";
import { API_TIMEOUT_MS, withTimeout } from "../../utils/timeout.utils";
import { parseStoredScopes } from "../../utils/twitch-oauth.client";
import { AccountType, TokenStatus } from "../../types/db-values";
import { logger } from "../../utils/logger";

/**
 * GET /me 的顯示資料解析自 auth.routes 移入 service
 * （routes 只做 HTTP 層）。查詢順序與次數不變：streamer 與
 * channel 兩查詢 Promise.all 並行；呼叫端仍須在 profile 完成後才查
 * consent snapshot / 預熱（見 auth.routes getMeHandler）。
 *
 * 輸入用 Pick<JWTPayload> 而非全選填介面：漏傳 twitchUserId 必須編譯
 * 失敗，否則會靜默回 JWT 舊 channelUrl（key 必填）。
 */
export async function resolveMeProfile(
  user:
    | Pick<JWTPayload, "streamerId" | "twitchUserId" | "displayName" | "avatarUrl" | "channelUrl">
    | undefined
) {
  let displayName = user?.displayName;
  let avatarUrl = user?.avatarUrl;
  let channelUrl = user?.channelUrl;

  // displayName/avatarUrl/channelUrl 是登入時寫進 JWT 的快取副本，
  // refresh 又把舊 claims 原樣重簽延 7 天，改名/換頭像後永不過期。
  // 比照 consentedAt 以 DB 為準；查無 streamer 列才退回 JWT 值。
  // channelUrl 由 channels.channelName 組（改名同步只更新 channelName，
  // channelUrl 欄位本身也會是舊值）。
  if (user?.streamerId) {
    // 兩支純讀各包 SHORT 有界逾時（主鍵／twitchChannelId
    // unique 索引點查），維持並行總界 5 秒而非循序 10 秒——鏈上
    // requireAuth 與 consent snapshot 各已 SHORT，循序會再加 5 秒貼爆
    // 前端 httpClient 15 秒；不比照 health 循序省一條被放棄連線，
    // 亦鎖並行。throw 由 getMeHandler 既有 catch 回 500，不退回
    // JWT 舊顯示值假裝正常。逾時每次最多放棄 2 條池連線且無同
    // 使用者去重（殘餘）；背景預熱不在此界內。
    const [streamerRecord, ownChannel] = await Promise.all([
      withTimeout(
        prisma.streamer.findUnique({
          where: { id: user.streamerId },
          select: { displayName: true, avatarUrl: true },
        }),
        API_TIMEOUT_MS.SHORT,
        "resolveMeProfile streamer lookup timed out"
      ),
      user.twitchUserId
        ? withTimeout(
            prisma.channel.findFirst({
              where: { streamerId: user.streamerId, twitchChannelId: user.twitchUserId },
              select: { channelName: true },
            }),
            API_TIMEOUT_MS.SHORT,
            "resolveMeProfile channel lookup timed out"
          )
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

/**
 * 目前 token 已授權 scope，供前端判斷是否需升級或重新授權。
 * 沒有 active token（失效、撤銷或不存在）必須回空陣列：這時收益同步與
 * 實況設定都會要求重新授權，回 null 會被前端當成未知而不給入口。
 * 查詢失敗或儲存值無法解析才回 null 表示未知（前端不提示），不可讓
 * /me 變 500。
 */
export async function resolveGrantedScopes(
  streamerId: string | undefined
): Promise<string[] | null> {
  if (!streamerId) return null;
  try {
    const token = await withTimeout(
      prisma.twitchToken.findFirst({
        where: {
          streamerId,
          ownerType: AccountType.STREAMER,
          status: TokenStatus.ACTIVE,
        },
        orderBy: { updatedAt: "desc" },
        select: { scopes: true },
      }),
      API_TIMEOUT_MS.SHORT,
      "resolveGrantedScopes lookup timed out"
    );
    return token ? parseStoredScopes(token.scopes) : [];
  } catch (error) {
    logger.warn("AuthAPI", "grantedScopes lookup failed", error);
    return null;
  }
}
