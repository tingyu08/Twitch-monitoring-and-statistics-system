import { prisma } from "../../db/prisma";

/** 頻道名稱正規化，須與 chat-listener-manager 一致（小寫、去 # 前綴）。 */
export function normalizeListenChannelName(channelName: string): string {
  return channelName.toLowerCase().replace(/^#/, "");
}

/**
 * 第 6 輪審查 ZY：POST /listen-channels 的 eligible 判定自
 * viewer.routes 移入 service（ARC-1：routes 只做 HTTP 層與監聽編排）。
 * 客戶端 isLive 不可信，一律以 DB 為準：只保留「使用者有追蹤且 DB
 * 顯示開台中」的頻道，避免任意用戶讓 bot 加入任意頻道、擠掉其他人
 * 的監聽名額。回傳正規化後的頻道名集合。
 */
export async function getEligibleListenChannelNames(viewerId: string): Promise<Set<string>> {
  const follows = await prisma.userFollow.findMany({
    where: { userId: viewerId, userType: "viewer" },
    select: { channel: { select: { channelName: true, isLive: true } } },
  });
  return new Set(
    follows
      .filter((follow) => follow.channel?.isLive)
      .map((follow) => normalizeListenChannelName(follow.channel.channelName))
  );
}
