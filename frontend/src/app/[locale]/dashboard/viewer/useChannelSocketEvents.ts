import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Socket } from "socket.io-client";
import type { FollowedChannel } from "@/lib/api/viewer";
import {
  applyChannelUpdate,
  applyStatsDelta,
  applyStreamOfflineUpdate,
  applyStreamOnlineUpdate,
} from "./viewerDashboard.helpers";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出（原頁面函式 454 行超標），
// effect 本體、依賴與清理順序與原版相同，呼叫端須在早退判斷前呼叫。
export function useChannelSocketEvents(
  socket: Socket | null,
  socketConnected: boolean,
  queryClient: QueryClient
) {
  // WebSocket 事件監聽（只處理開台/關台事件，觀眾數由 React Query 輪詢）
  useEffect(() => {
    if (!socket || !socketConnected) return;

    type ChannelMutation = {
      matcher: (channel: FollowedChannel) => boolean;
      updater: (channel: FollowedChannel) => FollowedChannel;
    };

    const pendingMutations: ChannelMutation[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushMutations = () => {
      const mutations = pendingMutations.splice(0, pendingMutations.length);
      queryClient.setQueryData<FollowedChannel[]>(["viewer", "channels"], (prev) => {
        if (!prev) return prev;

        let next = prev;
        for (const mutation of mutations) {
          const targetIndex = next.findIndex(mutation.matcher);
          /* istanbul ignore next */
          if (targetIndex === -1) continue;

          const current = next[targetIndex];
          const updated = mutation.updater(current);
          /* istanbul ignore next */
          if (updated === current) continue;

          if (next === prev) {
            next = prev.slice();
          }
          next[targetIndex] = updated;
        }

        return next;
      });

      flushTimer = null;
    };

    const updateSingleChannel = (
      matcher: (channel: FollowedChannel) => boolean,
      updater: (channel: FollowedChannel) => FollowedChannel
    ) => {
      pendingMutations.push({ matcher, updater });
      if (flushTimer) return;
      flushTimer = setTimeout(flushMutations, 180);
    };

    // 處理開台事件（即時通知）
    const handleStreamOnline = (data: {
      channelId: string;
      channelName: string;
      title?: string;
      gameName?: string;
      viewerCount?: number;
      startedAt?: string;
    }) => {
      console.log("[WebSocket] Stream online:", data);
      updateSingleChannel(
        (ch) => ch.id === data.channelId || ch.channelName === data.channelName,
        (ch) => {
          return applyStreamOnlineUpdate(ch, data);
        }
      );
    };

    // 處理關台事件（即時通知）
    const handleStreamOffline = (data: { channelId: string; channelName: string }) => {
      console.log("[WebSocket] Stream offline:", data);
      updateSingleChannel(
        (ch) => ch.id === data.channelId || ch.channelName === data.channelName,
        (ch) => {
          return applyStreamOfflineUpdate(ch);
        }
      );
    };

    const handleChannelUpdate = (data: {
      channelId?: string;
      channelName?: string;
      twitchChannelId?: string;
      title?: string;
      gameName?: string;
      viewerCount?: number;
      startedAt?: string;
    }) => {
      updateSingleChannel(
        (ch) =>
          ch.id === data.channelId ||
          ch.channelName === data.channelName ||
          ch.channelName === data.twitchChannelId,
        (ch) => {
          return applyChannelUpdate(ch, data);
        }
      );
    };

    const handleStatsUpdate = (data: { channelId: string; messageCountDelta: number }) => {
      if (data.messageCountDelta <= 0) return;

      updateSingleChannel(
        (ch) => ch.id === data.channelId,
        (ch) => applyStatsDelta(ch, data.messageCountDelta)
      );
    };

    const handleStatsBatchUpdate = (payload: {
      updates?: Array<{ channelId: string; messageCountDelta: number }>;
    }) => {
      const updates = payload?.updates || [];
      for (const update of updates) {
        if (update.messageCountDelta <= 0) continue;

        updateSingleChannel(
          (ch) => ch.id === update.channelId,
          (ch) => applyStatsDelta(ch, update.messageCountDelta)
        );
      }
    };

    socket.on("stream.online", handleStreamOnline);
    socket.on("stream.offline", handleStreamOffline);
    socket.on("channel.update", handleChannelUpdate);
    socket.on("stats-update", handleStatsUpdate);
    socket.on("stats-update-batch", handleStatsBatchUpdate);

    return () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
      }
      socket.off("stream.online", handleStreamOnline);
      socket.off("stream.offline", handleStreamOffline);
      socket.off("channel.update", handleChannelUpdate);
      socket.off("stats-update", handleStatsUpdate);
      socket.off("stats-update-batch", handleStatsBatchUpdate);
    };
  }, [socket, socketConnected, queryClient]);
}
