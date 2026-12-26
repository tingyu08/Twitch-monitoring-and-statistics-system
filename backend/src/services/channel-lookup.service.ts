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

/**
 * AED（rescore-2 #5）：頻道名 → channelId 的 DB 查詢形狀共用
 * （原 twitch-chat-heat、heartbeat-ingest-channel、viewer-message-lookup
 * 三份）。只抽查詢本身：各呼叫端的快取（LRU/負快取/TTL/sentinel）與
 * 錯誤處理（吞錯回 null / 往外拋）語意不同，原地保留不硬併。
 * 同名舊頻道不可搶先：監控中優先、其次最近更新。
 */
const CHANNEL_NAME_LOOKUP_ORDER = [{ isMonitored: "desc" }, { updatedAt: "desc" }] as const;

export async function findChannelIdByName(normalizedName: string): Promise<string | null> {
  const channel = await prisma.channel.findFirst({
    where: { channelName: normalizedName },
    orderBy: [...CHANNEL_NAME_LOOKUP_ORDER],
    select: { id: true },
  });
  return channel?.id ?? null;
}

export async function findChannelIdsByNames(
  normalizedNames: string[]
): Promise<Map<string, string>> {
  const channelIdByName = new Map<string, string>();
  if (normalizedNames.length === 0) {
    return channelIdByName;
  }
  const existingChannels = await prisma.channel.findMany({
    where: { channelName: { in: normalizedNames } },
    orderBy: [...CHANNEL_NAME_LOOKUP_ORDER],
    select: { id: true, channelName: true },
  });
  // 已依監控中/最近更新排序，同名只保留第一筆，不可被舊頻道覆蓋
  for (const channel of existingChannels) {
    const key = channel.channelName.toLowerCase();
    if (!channelIdByName.has(key)) {
      channelIdByName.set(key, channel.id);
    }
  }
  return channelIdByName;
}
