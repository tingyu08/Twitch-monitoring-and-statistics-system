import { useEffect, useRef } from "react";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出。diff effect 與卸載清理 effect
// 必須同住一個 hook 且不可合併/改空依賴：leaveChannel identity 變更時，
// 清理先用舊函式全部 leave 並清空紀錄，diff 再用新函式全部 join。
export function useSocketRoomMembership(
  socketRoomKey: string,
  joinChannel: (channelId: string) => void,
  leaveChannel: (channelId: string) => void
) {
  const joinedChannelIdsRef = useRef<Set<string>>(new Set());

  // Subscribe/unsubscribe by diff to avoid full reconnect storms on every channels update.
  // 第 6 輪審查 CQ：目標集合改為當頁 + 開台頻道；先 leave 再 join，
  // 換頁時騰出名額，避免短暫超過伺服器 50 房間上限而被拒。
  useEffect(() => {
    const nextChannelIds = new Set(socketRoomKey ? socketRoomKey.split(",") : []);
    const prevChannelIds = joinedChannelIdsRef.current;

    prevChannelIds.forEach((channelId) => {
      if (!nextChannelIds.has(channelId)) {
        leaveChannel(channelId);
      }
    });

    nextChannelIds.forEach((channelId) => {
      if (!prevChannelIds.has(channelId)) {
        joinChannel(channelId);
      }
    });

    joinedChannelIdsRef.current = nextChannelIds;
  }, [socketRoomKey, joinChannel, leaveChannel]);

  useEffect(() => {
    return () => {
      joinedChannelIdsRef.current.forEach((channelId) => {
        leaveChannel(channelId);
      });
      joinedChannelIdsRef.current.clear();
    };
  }, [leaveChannel]);
}
