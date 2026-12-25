import { prisma } from "../db/prisma";

/**
 * 第 6 輪審查 ZT：頻道存在檢查自各 stats controller 抽出共用
 * （streamer 公開統計、viewer 訊息統計），controller 不再直查 DB。
 * 只選 id，查詢形狀與抽出前一致。
 */
export async function channelExists(channelId: string): Promise<boolean> {
  const channel = await prisma.channel.findUnique({
    where: { id: channelId },
    select: { id: true },
  });
  return channel !== null;
}
