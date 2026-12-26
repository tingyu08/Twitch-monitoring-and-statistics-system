import { createContext, useContext } from "react";
import type { Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "./socket-events";

// ADS（rescore-2 #79）：socket 套用 socket-events 契約型別，
// emit/on 事件名與 payload 在編譯期鎖定。
export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// 使用環境變數或默認後端地址
export const SOCKET_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:4000";

interface SocketContextType {
  socket: AppSocket | null;
  connected: boolean;
  joinChannel: (channelId: string) => void;
  leaveChannel: (channelId: string) => void;
}

export const SocketContext = createContext<SocketContextType>({
  socket: null,
  connected: false,
  joinChannel: () => {},
  leaveChannel: () => {},
});

export const useSocket = () => useContext(SocketContext);
