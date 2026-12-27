import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { AppSocket } from "@/lib/socket";
import {
  parseChannelUpdatePayload,
  parseStatsUpdateBatchPayload,
  parseStatsUpdatePayload,
  parseStreamOfflinePayload,
  parseStreamOnlinePayload,
} from "@/lib/socket-event-guards";
import type { FollowedChannel } from "@/lib/api/viewer";
import {
  applyChannelUpdate,
  applyStatsDelta,
  applyStreamOfflineUpdate,
  applyStreamOnlineUpdate,
} from "./viewerDashboard.helpers";

// 自 viewer/page.tsx 抽出（原頁面函式 454 行超標），
// effect 本體、依賴與清理順序與原版相同，呼叫端須在早退判斷前呼叫。
export function useChannelSocketEvents(
  socket: AppSocket | null,
  socketConnected: boolean,
  queryClient: QueryClient
) {
  // WebSocket 事件監聽（開台/關台、channel.update、stats-update 皆在此處理，與輪詢並存）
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
          if (!current) continue;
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

    // 處理開台事件（即時通知）。先收 unknown 過守衛，
    // startedAt 為 string | null；channelId/channelName 有其一即可套用。
    const handleStreamOnline = (raw: unknown) => {
      const data = parseStreamOnlinePayload(raw);
      if (!data) {
        console.warn("[WebSocket] Ignoring malformed stream.online payload");
        return;
      }
      console.log("[WebSocket] Stream online:", data);
      updateSingleChannel(
        (ch) => ch.id === data.channelId || ch.channelName === data.channelName,
        (ch) => {
          return applyStreamOnlineUpdate(ch, data);
        }
      );
    };

    // 處理關台事件（即時通知）
    const handleStreamOffline = (raw: unknown) => {
      const data = parseStreamOfflinePayload(raw);
      if (!data) {
        console.warn("[WebSocket] Ignoring malformed stream.offline payload");
        return;
      }
      console.log("[WebSocket] Stream offline:", data);
      updateSingleChannel(
        (ch) => ch.id === data.channelId || ch.channelName === data.channelName,
        (ch) => {
          return applyStreamOfflineUpdate(ch);
        }
      );
    };

    const handleChannelUpdate = (raw: unknown) => {
      const data = parseChannelUpdatePayload(raw);
      if (!data) {
        console.warn("[WebSocket] Ignoring malformed channel.update payload");
        return;
      }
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

    const handleStatsUpdate = (raw: unknown) => {
      // delta 必須是有限數字，undefined/NaN 曾通過 <= 0 把 NaN 寫進快取。
      const data = parseStatsUpdatePayload(raw);
      if (!data) {
        console.warn("[WebSocket] Ignoring malformed stats-update payload");
        return;
      }
      if (data.messageCountDelta <= 0) return;

      updateSingleChannel(
        (ch) => ch.id === data.channelId,
        (ch) => applyStatsDelta(ch, data.messageCountDelta)
      );
    };

    const handleStatsBatchUpdate = (raw: unknown) => {
      const payload = parseStatsUpdateBatchPayload(raw);
      if (!payload) {
        console.warn("[WebSocket] Ignoring malformed stats-update-batch payload");
        return;
      }
      const updates = payload.updates;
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
