import { useCallback, useEffect, useRef } from "react";
import { viewerApi, type FollowedChannel } from "@/lib/api/viewer";
import { buildListenChannelsPayload } from "./viewerDashboard.helpers";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，去重 key 與失敗還原守衛不變。
export function useListenChannelsNotification(channelList: FollowedChannel[]) {
  const lastNotifiedChannelsRef = useRef<string>("");

  // 通知後端監聽追蹤清單中的所有開台頻道（避免翻頁後停止計數）
  const notifyListenChannels = useCallback(async (channelsToListen: FollowedChannel[]) => {
    const liveChannels = buildListenChannelsPayload(channelsToListen);

    // 建立唯一識別碼避免重複通知
    const channelKey = liveChannels
      .map((ch) => ch.channelName)
      .sort()
      .join(",");
    if (channelKey === lastNotifiedChannelsRef.current) {
      return; // 相同的頻道列表，不重複通知
    }
    const previousKey = lastNotifiedChannelsRef.current;
    lastNotifiedChannelsRef.current = channelKey;

    /* istanbul ignore next */
    if (liveChannels.length > 0) {
      // 第 6 輪審查 BO N4：setListenChannels 失敗時（網路錯誤 / 非 2xx）回傳 null，
      // 成功一律是 { success: true, ... }。失敗要還原去重 key，下次輪詢才會重送；
      // 只在 key 仍是本次值時還原，避免蓋掉等待期間已送出的較新清單。
      const result = await viewerApi.setListenChannels(liveChannels);
      if (!result && lastNotifiedChannelsRef.current === channelKey) {
        lastNotifiedChannelsRef.current = previousKey;
      }
    }
  }, []);

  // 當追蹤清單變更時通知後端（含初次載入與直播狀態切換）
  useEffect(() => {
    if (channelList.length > 0) {
      void notifyListenChannels(channelList);
    }
  }, [channelList, notifyListenChannels]);
}
