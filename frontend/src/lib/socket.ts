import { createContext, useContext } from "react";
import type { Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "./socket-events";
import { resolvePublicBackendUrl } from "./backend-url";

// socket 套用 socket-events 契約型別，
// emit/on 事件名與 payload 在編譯期鎖定。
export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// 統一解析（lib/backend-url）；production 缺設定回 null，
// useWebSocket 不建立連線並警告，不再靜默連 localhost 無聲失效。
export const SOCKET_URL: string | null = resolvePublicBackendUrl();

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
