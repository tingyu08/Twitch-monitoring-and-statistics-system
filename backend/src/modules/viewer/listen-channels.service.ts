import { prisma } from "../../db/prisma";
import { chatListenerManager } from "../../services/chat-listener-manager";

/** 頻道名稱正規化，須與 chat-listener-manager 一致（小寫、去 # 前綴）。 */
export function normalizeListenChannelName(channelName: string): string {
  return channelName.toLowerCase().replace(/^#/, "");
}

/**
 * 第 6 輪審查 ZY：POST /listen-channels 的 eligible 判定自
 * viewer.routes 移入 service（ARC-1：routes 只做 HTTP 層轉接）。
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

// 每請求最多以高優先級（10）新加入的頻道數（= dashboard 每頁頻道數
// CHANNELS_PER_PAGE，frontend/src/app/[locale]/dashboard/viewer/page.tsx:26）。
// 超過者以預設優先級（1）加入；已在監聽者不計入、也不覆寫其優先級。
// K 算「嘗試加入」的次數（不論成功與否），才能真正限制 JOIN 成本。
// 注意：前端 httpClient 預設 15 秒 timeout，setListenChannels 已覆寫為
// 90 秒：依序 JOIN 受 Twitch 速率限制（約 20 個/11 秒），且單一
// 頻道 join 上限即 15 秒，15 秒預設值會在後端仍處理時先中止、還原
// 去重 key 並重送整份清單。90 秒涵蓋上限 80 個頻道的排隊時間。
const LISTEN_CHANNELS_HIGH_PRIORITY_COUNT = 24;

export interface SetListenChannelsResult {
  listening: string[];
  /** 請求 ∩ 合格（有追蹤且開台中）的頻道數，非合格總數。 */
  requestedEligibleCount: number;
  skippedNotEligible: number;
  /** 新加入嘗試未成功數（容量不足、取不到分散式鎖或 JOIN 失敗皆計入）。 */
  skippedCapacity: number;
}

/**
 * AEP #55：監聽名額演算法自 viewer.routes 移入（路由只留 HTTP 轉接）。
 * requestListen 中途拋錯時前面已加入的頻道留著、錯誤往外丟（路由回
 * 500），不在此加 try/catch 改掉既有語意。
 */
export async function setListenChannels(
  viewerId: string,
  channels: Array<{ channelName: string; isLive: boolean }>
): Promise<SetListenChannelsResult> {
  // 客戶端 isLive 不可信，一律以 DB 為準（eligible 判定在
  // getEligibleListenChannelNames）。requestedNames 先算、再查 DB、
  // 最後才讀已在監聽清單，順序不可變（ZY 測試鎖定）。
  const requestedNames = Array.from(
    new Set(
      channels
        .map((ch) => normalizeListenChannelName(ch.channelName))
        .filter((name) => name.length > 0)
    )
  );
  const eligibleNames = await getEligibleListenChannelNames(viewerId);
  const toListen = requestedNames.filter((name) => eligibleNames.has(name));
  const skippedNotEligible = requestedNames.length - toListen.length;

  // 已在監聽者不計入 K，也不傳 priority（requestListen 會直接覆寫原有
  // 優先級；排在 K 之後的已監聽頻道若被降級，接著就可能被驅逐）。
  // 已在監聽者狀態不一致時 requestListen 內部會重新 JOIN，不算在 K 裡。
  const alreadyListening = new Set(
    chatListenerManager.getChannels().map((info) => info.channelName)
  );

  // 依序呼叫（不用 Promise.all）：requestListen 先同步檢查容量、await
  // joinChannel 後才登記；並行送出時每個檢查都看不到彼此的加入，容量
  // 上限會被完全繞過。依序也能配合 Twitch 的 JOIN 速率限制。
  const listening: string[] = [];
  let newJoinAttempts = 0;
  let skippedCapacity = 0;
  for (const channelName of toListen) {
    const isNew = !alreadyListening.has(channelName);
    const options = isNew
      ? {
          isLive: true,
          priority: newJoinAttempts < LISTEN_CHANNELS_HIGH_PRIORITY_COUNT ? 10 : 1,
        }
      : { isLive: true };
    if (isNew) {
      newJoinAttempts += 1;
    }
    const ok = await chatListenerManager.requestListen(channelName, options);
    if (ok) {
      listening.push(channelName);
    } else if (isNew) {
      skippedCapacity += 1;
    }
  }

  return {
    listening,
    requestedEligibleCount: toListen.length,
    skippedNotEligible,
    skippedCapacity,
  };
}
