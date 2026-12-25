/**
 * useWebSocket Hook
 * WebSocket connection management with exponential backoff reconnection
 *
 * Reconnection strategy:
 * - Initial delay: 1s
 * - Max delay: 30s
 * - Backoff multiplier: 2x
 * - Pattern: 1s → 2s → 4s → 8s → 16s → 30s → 30s...
 */

import { useEffect, useLayoutEffect, useRef, useCallback, useState } from "react";
import { io, Socket } from "socket.io-client";
import { httpClient } from "@/lib/api/httpClient";

const SOCKET_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:4000";

// 第 2 輪審查 H1：向後端換取 60 秒短效 socket token（POST /api/auth/socket-token，
// 同源 rewrite，帶 HttpOnly cookie）。每次連線都重新取，不要快取。
async function fetchSocketToken(): Promise<string> {
  const data = await httpClient<{ token: string }>("/api/auth/socket-token", {
    method: "POST",
    // WJ（TYP-4）：形狀不符直接丟錯走既有重連退避，不拿 undefined token 連線
    validate: (data): data is { token: string } =>
      !!data && typeof data === "object" && typeof (data as { token?: unknown }).token === "string",
  });
  return data.token;
}

// Reconnection constants
const INITIAL_DELAY_MS = 1000; // 1 second
const MAX_DELAY_MS = 30000; // 30 seconds
const BACKOFF_MULTIPLIER = 2;
// 第 6 輪審查 DH：連上後要穩定這麼久才重置退避。DB 故障時伺服器會在 connect 後
// 立刻踢掉連線，若一連上就重置，client 會每秒 connect→被踢→重連，持續打 DB。
const STABLE_CONNECTION_MS = 15000;

// 第 6 輪審查 DH：斷線 / 手動斷線 / 重建 socket / 卸載時取消「連線穩定」計時
function clearTimer(ref: { current: NodeJS.Timeout | null }): void {
  if (ref.current) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

export interface WebSocketOptions {
  /** Enable/disable auto-connect on mount */
  autoConnect?: boolean;
  /** Called when connected */
  onConnect?: (socket: Socket) => void;
  /** Called when disconnected */
  onDisconnect?: (reason: string) => void;
  /** Called on connection error */
  onError?: (error: Error) => void;
  /** Called when reconnecting (with attempt number and delay) */
  onReconnecting?: (attempt: number, delayMs: number) => void;
  /** Called when max retries exhausted (optional limit) */
  onMaxRetriesReached?: () => void;
  /** Maximum reconnection attempts (undefined = infinite) */
  maxRetries?: number;
}

export interface WebSocketState {
  socket: Socket | null;
  connected: boolean;
  connecting: boolean;
  reconnectAttempt: number;
  nextReconnectDelay: number;
}

export interface WebSocketActions {
  connect: () => void;
  disconnect: () => void;
  resetReconnect: () => void;
}

export function useWebSocket(options: WebSocketOptions = {}): WebSocketState & WebSocketActions {
  const {
    autoConnect = true,
    onConnect,
    onDisconnect,
    onError,
    onReconnecting,
    onMaxRetriesReached,
    maxRetries,
  } = options;

  const [state, setState] = useState<WebSocketState>({
    socket: null,
    connected: false,
    connecting: false,
    reconnectAttempt: 0,
    nextReconnectDelay: INITIAL_DELAY_MS,
  });

  const socketRef = useRef<Socket | null>(null);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // 第 6 輪審查 DH：連線穩定計時器，到期才把退避歸零
  const stableTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectAttemptRef = useRef(0);
  const currentDelayRef = useRef(INITIAL_DELAY_MS);
  const isManualDisconnectRef = useRef(false);
  // 第 5 輪審查 AP：socket token 拿 401（httpClient 已自動 refresh 過仍
  // 401 = session 真的失效）就停止重連，不要每 30 秒無限打限流額度。
  // connect() 會清掉旗標，重新登入時 SocketProvider 呼叫 connect 恢復。
  const authFailedRef = useRef(false);
  const isMountedRef = useRef(true);
  const isInitializedRef = useRef(false);
  const scheduleReconnectRef = useRef<(() => void) | null>(null);

  // Store callbacks in refs to avoid dependency issues
  const onConnectRef = useRef(onConnect);
  const onDisconnectRef = useRef(onDisconnect);
  const onErrorRef = useRef(onError);
  const onReconnectingRef = useRef(onReconnecting);
  const onMaxRetriesReachedRef = useRef(onMaxRetriesReached);
  const maxRetriesRef = useRef(maxRetries);

  // Update refs when callbacks change
  useEffect(() => {
    onConnectRef.current = onConnect;
  }, [onConnect]);

  useEffect(() => {
    onDisconnectRef.current = onDisconnect;
  }, [onDisconnect]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    onReconnectingRef.current = onReconnecting;
  }, [onReconnecting]);

  useEffect(() => {
    onMaxRetriesReachedRef.current = onMaxRetriesReached;
  }, [onMaxRetriesReached]);

  useEffect(() => {
    maxRetriesRef.current = maxRetries;
  }, [maxRetries]);

  /**
   * Reset reconnection state
   * Note: Using refs for all external values to avoid dependency issues
   */
  const resetReconnect = useCallback(() => {
    // Clear timeout inline to avoid dependency
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    currentDelayRef.current = INITIAL_DELAY_MS;
    if (isMountedRef.current) {
      setState((prev) => ({
        ...prev,
        reconnectAttempt: 0,
        nextReconnectDelay: INITIAL_DELAY_MS,
      }));
    }
  }, []); // No dependencies - all values come from refs

  /**
   * Schedule reconnection with exponential backoff
   * Note: Using refs for all external values to avoid dependency issues
   */
  const scheduleReconnect = useCallback(() => {
    if (isManualDisconnectRef.current || authFailedRef.current) {
      return;
    }

    // Check max retries
    if (
      maxRetriesRef.current !== undefined &&
      reconnectAttemptRef.current >= maxRetriesRef.current
    ) {
      console.log(
        `[WebSocket] Max retries (${maxRetriesRef.current}) reached, stopping reconnection`
      );
      onMaxRetriesReachedRef.current?.();
      return;
    }

    // 第 6 輪審查 DB：disconnect 與 connect_error 可能接連觸發，先清掉既有排程避免重複計時
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    const delay = currentDelayRef.current;
    const attempt = reconnectAttemptRef.current + 1;

    console.log(`[WebSocket] Scheduling reconnect attempt ${attempt} in ${delay}ms`);
    onReconnectingRef.current?.(attempt, delay);

    if (isMountedRef.current) {
      setState((prev) => ({
        ...prev,
        reconnectAttempt: attempt,
        nextReconnectDelay: delay,
        connecting: true,
      }));
    }

    reconnectTimeoutRef.current = setTimeout(() => {
      if (!isMountedRef.current || isManualDisconnectRef.current) {
        return;
      }

      reconnectAttemptRef.current = attempt;
      // Calculate next delay inline to avoid dependency
      currentDelayRef.current = Math.min(delay * BACKOFF_MULTIPLIER, MAX_DELAY_MS);

      // Attempt to reconnect
      if (socketRef.current) {
        console.log(`[WebSocket] Attempting reconnect (attempt ${attempt})`);
        socketRef.current.connect();
      }
    }, delay);
  }, []); // No dependencies - all values come from refs

  // Store scheduleReconnect in ref so createSocket can use it without dependency。
  // VS：eslint-config-next 16.5 的 react-hooks/refs 禁止 render 期間寫 ref，
  // 改 layout effect 同步（commit 階段執行，socket 事件插不進來）。
  useLayoutEffect(() => {
    scheduleReconnectRef.current = scheduleReconnect;
  }, [scheduleReconnect]);

  /**
   * Create and configure socket
   * Note: Using refs for all external values to avoid dependency issues
   */
  const createSocket = useCallback(() => {
    if (typeof window === "undefined") return null;

    console.log("[WebSocket] Creating new socket connection");

    const socket = io(SOCKET_URL, {
      withCredentials: true,
      transports: ["websocket", "polling"],
      path: "/socket.io",
      // Disable built-in reconnection - we handle it ourselves
      reconnection: false,
      // Connection timeout
      timeout: 10000,
      // 第 2 輪審查 H1：socket token 只有 60 秒效期，每次（重）連線都要
      // 重新取一個新的，所以用 auth 函數而不是靜態 token。取 token 走
      // 同源 /api rewrite（帶 HttpOnly cookie），失敗時交空物件讓
      // 伺服器端 io.use 拒絕這次 handshake。
      auth: (cb) => {
        fetchSocketToken()
          .then((token) => cb({ token }))
          .catch((err) => {
            console.error("[WebSocket] Failed to fetch socket token:", err);
            if ((err as { status?: number })?.status === 401) {
              authFailedRef.current = true;
            }
            cb({});
          });
      },
    });

    // Connection established
    socket.on("connect", () => {
      console.log("[WebSocket] Connected:", socket.id);
      const transport = socket.io.engine.transport.name;
      console.log("[WebSocket] Transport:", transport);

      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      isManualDisconnectRef.current = false;

      // 第 6 輪審查 DH：退避不在 connect 當下歸零，等連線穩定 STABLE_CONNECTION_MS
      // 後才重置；期間斷線（例如 DB 故障被伺服器踢）會沿用並繼續加倍退避。
      clearTimer(stableTimeoutRef);
      stableTimeoutRef.current = setTimeout(() => {
        stableTimeoutRef.current = null;
        reconnectAttemptRef.current = 0;
        currentDelayRef.current = INITIAL_DELAY_MS;
        if (isMountedRef.current) {
          setState((prev) => ({
            ...prev,
            reconnectAttempt: 0,
            nextReconnectDelay: INITIAL_DELAY_MS,
          }));
        }
      }, STABLE_CONNECTION_MS);

      if (isMountedRef.current) {
        setState((prev) => ({
          ...prev,
          socket,
          connected: true,
          connecting: false,
        }));
      }

      onConnectRef.current?.(socket);

      // Log transport upgrade
      socket.io.engine.on("upgrade", (transport) => {
        console.log("[WebSocket] Transport upgraded to:", transport.name);
      });
    });

    // Disconnection
    socket.on("disconnect", (reason) => {
      console.log("[WebSocket] Disconnected:", reason);
      clearTimer(stableTimeoutRef);

      if (isMountedRef.current) {
        setState((prev) => ({
          ...prev,
          connected: false,
          connecting: false,
        }));
      }

      onDisconnectRef.current?.(reason);

      // 第 6 輪審查 DB：內建 reconnection 已關閉，原本只對 server disconnect / transport
      // close / transport error 排程重連，"ping timeout"、"parse error" 等其他原因會讓即時
      // 推播無聲永久中斷。改成除了 "io client disconnect"（自己呼叫 disconnect）外一律重連。
      if (!isManualDisconnectRef.current && reason !== "io client disconnect") {
        scheduleReconnectRef.current?.();
      }
    });

    // Connection error
    socket.on("connect_error", (error) => {
      console.error("[WebSocket] Connection error:", error.message);

      if (isMountedRef.current) {
        setState((prev) => ({
          ...prev,
          connected: false,
          connecting: false,
        }));
      }

      onErrorRef.current?.(error);

      // Schedule reconnect on connection error
      if (!isManualDisconnectRef.current) {
        scheduleReconnectRef.current?.();
      }
    });

    return socket;
  }, []); // No dependencies - all values come from refs

  /**
   * Connect to WebSocket
   * Note: Using refs for all external values to avoid dependency issues
   */
  const connect = useCallback(() => {
    clearTimer(stableTimeoutRef);
    // Clean up existing socket
    if (socketRef.current) {
      socketRef.current.removeAllListeners();
      socketRef.current.disconnect();
    }

    // Clear timeout inline to avoid dependency
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    isManualDisconnectRef.current = false;
    authFailedRef.current = false;

    setState((prev) => ({
      ...prev,
      connecting: true,
    }));

    const socket = createSocket();
    if (socket) {
      socketRef.current = socket;
      setState((prev) => ({
        ...prev,
        socket,
      }));
    }
  }, [createSocket]);

  /**
   * Disconnect from WebSocket
   * Note: Using refs for all external values to avoid dependency issues
   */
  const disconnect = useCallback(() => {
    console.log("[WebSocket] Manual disconnect requested");
    isManualDisconnectRef.current = true;
    clearTimer(stableTimeoutRef);

    // Clear timeout and reset inline to avoid dependencies
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    currentDelayRef.current = INITIAL_DELAY_MS;

    if (socketRef.current) {
      socketRef.current.disconnect();
    }

    setState((prev) => ({
      ...prev,
      connected: false,
      connecting: false,
      reconnectAttempt: 0,
      nextReconnectDelay: INITIAL_DELAY_MS,
    }));
  }, []); // No dependencies - all values come from refs

  // 第 6 輪審查 DB：分頁回到前景或網路恢復時，若 socket 未連線（例如退避到 30 秒或
  // 已達 maxRetries 放棄），重置退避並立即重連，不要讓使用者等下一輪計時。
  useEffect(() => {
    if (typeof window === "undefined") return;

    const reconnectNowIfDisconnected = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const socket = socketRef.current;
      if (!socket || socket.connected) return;
      if (isManualDisconnectRef.current || authFailedRef.current) return;

      console.log("[WebSocket] Page visible / back online, reconnecting now");
      resetReconnect();
      socket.connect();
    };

    document.addEventListener("visibilitychange", reconnectNowIfDisconnected);
    window.addEventListener("online", reconnectNowIfDisconnected);
    return () => {
      document.removeEventListener("visibilitychange", reconnectNowIfDisconnected);
      window.removeEventListener("online", reconnectNowIfDisconnected);
    };
  }, [resetReconnect]);

  // Auto-connect on mount if enabled - only run once
  useEffect(() => {
    isMountedRef.current = true;

    // Only initialize once
    if (!isInitializedRef.current && autoConnect) {
      isInitializedRef.current = true;
      connect();
    }

    return () => {
      isMountedRef.current = false;
      clearTimer(stableTimeoutRef);
      // Clear timeout inline
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }

      if (socketRef.current) {
        socketRef.current.removeAllListeners();
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
    // Only depend on autoConnect for the initial setup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConnect]);

  return {
    ...state,
    connect,
    disconnect,
    resetReconnect,
  };
}

export default useWebSocket;
