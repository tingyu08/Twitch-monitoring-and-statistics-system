"use client";

import React, { useEffect, useCallback, useRef } from "react";
import { SocketContext, type AppSocket } from "@/lib/socket";
import {
  parseChatHeatPayload,
  parseStreamOfflinePayload,
  parseStreamOnlinePayload,
  parseStreamRaidPayload,
} from "@/lib/socket-event-guards";
import { useAuthSession } from "@/features/auth/AuthContext";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useWebSocket } from "@/hooks/useWebSocket";

// 第 6 輪審查 CQ：與後端 websocket.gateway MAX_CHANNEL_ROOMS_PER_SOCKET 一致。
const MAX_CHANNEL_ROOMS = 50;

export function SocketProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuthSession();
  const t = useTranslations("common.notifications");
  const joinedChannelsRef = useRef<Set<string>>(new Set());
  const prevUserRef = useRef<typeof user>(null);

  // Event handlers for WebSocket lifecycle
  const handleConnect = useCallback((socket: AppSocket) => {
    console.log("[SocketProvider] Connected:", socket.id);

    // 第 2 輪審查 H1：viewer 房間已由伺服器端在連線時依驗證過的 socket
    // token 直接加入，不再由 client 發 join-viewer（舊事件已成 no-op）。

    // Re-join any previously joined channels
    joinedChannelsRef.current.forEach((channelId) => {
      socket.emit("join-channel", channelId);
    });
  }, []);

  const handleDisconnect = useCallback((reason: string) => {
    console.log("[SocketProvider] Disconnected:", reason);
  }, []);

  const handleReconnecting = useCallback((attempt: number, delayMs: number) => {
    console.log(`[SocketProvider] Reconnecting in ${delayMs}ms (attempt ${attempt})`);
  }, []);

  const handleError = useCallback((error: Error) => {
    console.error("[SocketProvider] Connection error:", error.message);
  }, []);

  // Initialize WebSocket with exponential backoff
  const { socket, connected, reconnectAttempt, connect, disconnect } = useWebSocket({
    autoConnect: false, // We'll connect manually when user is available
    onConnect: handleConnect,
    onDisconnect: handleDisconnect,
    onReconnecting: handleReconnecting,
    onError: handleError,
  });

  // Implement join/leave channel methods
  const joinChannel = useCallback(
    (channelId: string) => {
      if (!channelId) return;

      // Track joined channels locally
      if (!joinedChannelsRef.current.has(channelId)) {
        // 第 6 輪審查 CQ：與伺服器每 socket 50 房間上限一致，超過不送也不追蹤，
        // 避免重連時把超額頻道全部重送、在伺服器端逐筆被拒。
        if (joinedChannelsRef.current.size >= MAX_CHANNEL_ROOMS) {
          if (process.env.NODE_ENV !== "production") {
            console.warn(
              `[SocketProvider] Channel room limit (${MAX_CHANNEL_ROOMS}) reached, skip: ${channelId}`
            );
          }
          return;
        }
        joinedChannelsRef.current.add(channelId);
        console.log(`[SocketProvider] Tracking channel join: ${channelId}`);

        if (socket?.connected) {
          // Backend expects a string ID, not an object
          socket.emit("join-channel", channelId);
        }
      }
    },
    [socket]
  );

  const leaveChannel = useCallback(
    (channelId: string) => {
      if (!channelId) return;

      if (joinedChannelsRef.current.has(channelId)) {
        joinedChannelsRef.current.delete(channelId);
        console.log(`[SocketProvider] Tracking channel leave: ${channelId}`);

        if (socket?.connected) {
          socket.emit("leave-channel", channelId);
        }
      }
    },
    [socket]
  );

  // Connect/disconnect based on user authentication - only when user actually changes
  // 第 3 輪審查 L4：這裡刻意不處理「已登入使用者 A 切換成已登入使用者 B」——
  // 同一個 SPA 生命週期裡碰不到：fetchUser 只在 mount 與 authUnknown 背景
  // 重試時跑（ACL），refresh 在正式程式碼裡沒有呼叫端，logout 會整頁跳轉，
  // login 是 OAuth 整頁重導；user 只會從 null 變成某人。authUnknown 期間
  // 從未連線，延遲解析成 B 時走 null→B 的 connect() 並重取 token，不會
  // 以舊身分連線，所以不在這裡加防禦性分支。
  useEffect(() => {
    const userChanged = prevUserRef.current !== user;
    const wasLoggedIn = !!prevUserRef.current;
    const isLoggedIn = !!user;

    prevUserRef.current = user;

    // Only act on actual user state changes
    if (!userChanged) return;

    if (isLoggedIn && !wasLoggedIn) {
      // User logged in
      connect();
    } else if (!isLoggedIn && wasLoggedIn) {
      // User logged out
      joinedChannelsRef.current.clear();
      disconnect();
    }
  }, [user, connect, disconnect]);

  // Set up event listeners when socket is available
  useEffect(() => {
    if (!socket) return;

    const warnMalformed = (event: string) =>
      console.warn(`[SocketProvider] Ignoring malformed ${event} payload`);
    // 監聽直播事件。ADS（#79）：handler 先收 unknown 過 runtime 守衛，
    // startedAt 為 string | null（舊宣告必填 string 與後端漂移）；
    // toast 需要 channelName，缺席或形狀錯誤忽略並 warn，不靜默。
    const handleStreamOnline = (raw: unknown) => {
      const data = parseStreamOnlinePayload(raw);
      if (!data?.channelName) return warnMalformed("stream.online");
      console.log("Stream Online:", data);
      // 第 6 輪審查 EK：後端防抖擋下的開台只同步狀態（notify:false），不跳 toast
      if (data.notify === false) return;
      toast.success(`${data.channelName} ${t("streamOnline")}`, {
        description: t("clickToWatch"),
        action: {
          label: t("watchBtn"),
          onClick: () => window.open(`https://twitch.tv/${data.channelName}`, "_blank"),
        },
        duration: 10000,
      });
    };

    const handleStreamOffline = (raw: unknown) => {
      const data = parseStreamOfflinePayload(raw);
      if (!data?.channelName) return warnMalformed("stream.offline");
      console.log("Stream Offline:", data);
      toast.info(`${data.channelName} ${t("streamOffline")}`);
    };

    // P1 Optimization: channel.update removed - now handled by React Query refetchInterval

    // 監聯聊天室熱度
    // 第 6 輪審查 CX：payload 不再含聊天訊息，toast 不顯示 description
    const handleChatHeat = (raw: unknown) => {
      const data = parseChatHeatPayload(raw);
      if (!data) return warnMalformed("chat.heat");
      console.log("Chat Heat:", data);
      toast.warning(`${data.channelName} ${t("chatHeat")} 🔥 (${data.heatLevel}+ / 5s)`, {
        duration: 5000,
        className: "border-orange-500 bg-orange-50 dark:bg-orange-900/20",
      });
    };

    // 監聽 Raid 事件
    const handleStreamRaid = (raw: unknown) => {
      const data = parseStreamRaidPayload(raw);
      if (!data) return warnMalformed("stream.raid");
      console.log("Raid:", data);
      toast.success(`🚀 ${data.raider} → ${data.channelName}`, {
        description: `${t("raidAlert", {
          raider: data.raider,
          target: data.channelName,
        })} (${data.viewers} ${t("viewers")})`,
        duration: 8000,
        className: "border-purple-500 bg-purple-50 dark:bg-purple-900/20",
      });
    };

    // Register event listeners
    socket.on("stream.online", handleStreamOnline);
    socket.on("stream.offline", handleStreamOffline);
    socket.on("chat.heat", handleChatHeat);
    socket.on("stream.raid", handleStreamRaid);

    // Cleanup
    return () => {
      socket.off("stream.online", handleStreamOnline);
      socket.off("stream.offline", handleStreamOffline);
      socket.off("chat.heat", handleChatHeat);
      socket.off("stream.raid", handleStreamRaid);
    };
  }, [socket, t]);

  // Log reconnection attempts for debugging
  useEffect(() => {
    if (reconnectAttempt > 0) {
      console.log(`[SocketProvider] Reconnection attempt: ${reconnectAttempt}`);
    }
  }, [reconnectAttempt]);

  return (
    <SocketContext.Provider value={{ socket, connected, joinChannel, leaveChannel }}>
      {children}
    </SocketContext.Provider>
  );
}
