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

import {
  useEffect,
  useRef,
  useCallback,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { io as IoFn } from "socket.io-client";
import type { AppSocket } from "@/lib/socket";
import { httpClient } from "@/lib/api/httpClient";
import { SOCKET_URL } from "@/lib/socket";
import { warnMissingBackendUrlOnce } from "@/lib/backend-url";

// H1：向後端換取 60 秒短效 socket token（POST /api/auth/socket-token，
// 同源 rewrite，帶 HttpOnly cookie）。每次連線都重新取，不要快取。
async function fetchSocketToken(): Promise<string> {
  const data = await httpClient<{ token: string }>("/api/auth/socket-token", {
    method: "POST",
    // 形狀不符直接丟錯走既有重連退避，不拿 undefined token 連線
    validate: (data): data is { token: string } =>
      !!data && typeof data === "object" && typeof (data as { token?: unknown }).token === "string",
  });
  return data.token;
}

// socket.io-client 改連線時才動態載入：SocketProvider 掛在
// [locale] layout，靜態 import 讓每頁 first-load 都含整個 client。
// 載入成功後 io 存模組變數，之後的 connect() 維持同步建立；
// 載入失敗清掉 promise 快取，下次重連重新 import（部署後舊 chunk
// 失效時重抓不到就走既有退避，清單輪詢仍在，不強制重新整理）。
let cachedIo: typeof IoFn | null = null;
let ioLoadPromise: Promise<typeof IoFn> | null = null;
function loadIo(): Promise<typeof IoFn> {
  if (cachedIo) return Promise.resolve(cachedIo);
  ioLoadPromise ??= import("socket.io-client")
    .then((mod) => {
      cachedIo = mod.io;
      return mod.io;
    })
    .catch((error: unknown) => {
      ioLoadPromise = null;
      throw error;
    });
  return ioLoadPromise;
}

// Reconnection constants
const INITIAL_DELAY_MS = 1000; // 1 second
const MAX_DELAY_MS = 30000; // 30 seconds
const BACKOFF_MULTIPLIER = 2;
// 連上後要穩定這麼久才重置退避。DB 故障時伺服器會在 connect 後
// 立刻踢掉連線，若一連上就重置，client 會每秒 connect→被踢→重連，持續打 DB。
const STABLE_CONNECTION_MS = 15000;

// 斷線 / 手動斷線 / 重建 socket / 卸載時取消計時器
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
  onConnect?: (socket: AppSocket) => void;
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
  socket: AppSocket | null;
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

type SetWebSocketState = Dispatch<SetStateAction<WebSocketState>>;

// 排程重連、建 socket 與建立連線抽模組層函數，deps 具名物件
// 傳 refs——多數 ref 同型別，位置參數傳錯
// TypeScript 抓不到。邏輯逐字搬移，只改 optionsRef 讀回呼與 clearTimer。
interface ScheduleReconnectDeps {
  socketRef: RefObject<AppSocket | null>;
  reconnectTimeoutRef: RefObject<NodeJS.Timeout | null>;
  reconnectAttemptRef: RefObject<number>;
  currentDelayRef: RefObject<number>;
  isManualDisconnectRef: RefObject<boolean>;
  authFailedRef: RefObject<boolean>;
  isMountedRef: RefObject<boolean>;
  optionsRef: RefObject<WebSocketOptions>;
  setState: SetWebSocketState;
  // 尚無 socket（client chunk 載入失敗）時計時器到期改走完整
  // connect 流程重新載入，不可只對既有 socket 呼叫 connect()
  reconnectWithoutSocket: () => void;
}

function scheduleReconnectAttempt(deps: ScheduleReconnectDeps): void {
  const {
    socketRef,
    reconnectTimeoutRef,
    reconnectAttemptRef,
    currentDelayRef,
    isManualDisconnectRef,
    authFailedRef,
    isMountedRef,
    optionsRef,
    setState,
    reconnectWithoutSocket,
  } = deps;
  if (isManualDisconnectRef.current || authFailedRef.current) {
    return;
  }

  // Check max retries
  const { maxRetries, onMaxRetriesReached, onReconnecting } = optionsRef.current;
  if (maxRetries !== undefined && reconnectAttemptRef.current >= maxRetries) {
    console.log(`[WebSocket] Max retries (${maxRetries}) reached, stopping reconnection`);
    onMaxRetriesReached?.();
    return;
  }

  // disconnect 與 connect_error 可能接連觸發，先清掉既有排程避免重複計時
  clearTimer(reconnectTimeoutRef);

  const delay = currentDelayRef.current;
  const attempt = reconnectAttemptRef.current + 1;

  console.log(`[WebSocket] Scheduling reconnect attempt ${attempt} in ${delay}ms`);
  onReconnecting?.(attempt, delay);

  if (isMountedRef.current) {
    setState((prev) => ({
      ...prev,
      reconnectAttempt: attempt,
      nextReconnectDelay: delay,
      connecting: true,
    }));
  }

  reconnectTimeoutRef.current = setTimeout(() => {
    // 計時器觸發後 ref 要歸 null，否則非 null 不再代表「已有排程」
    reconnectTimeoutRef.current = null;
    if (!isMountedRef.current || isManualDisconnectRef.current) {
      return;
    }

    reconnectAttemptRef.current = attempt;
    currentDelayRef.current = Math.min(delay * BACKOFF_MULTIPLIER, MAX_DELAY_MS);

    // Attempt to reconnect
    console.log(`[WebSocket] Attempting reconnect (attempt ${attempt})`);
    if (socketRef.current) {
      socketRef.current.connect();
    } else {
      reconnectWithoutSocket();
    }
  }, delay);
}

// 同步 transport 順序到 ref 與現有 Manager 的 opts。
// opts.transports 只寫不讀：engine 建立時會就地把它換成 transport class
// 陣列，每次都指定新的字串陣列，下次 socket.connect() 建新 engine 時
// socket.io-client 會重新對應。改 opts 已用真 client/server 實測有效。
function applyTransportOrder(
  pollingFirstRef: RefObject<boolean>,
  socket: AppSocket,
  pollingFirst: boolean
): void {
  pollingFirstRef.current = pollingFirst;
  socket.io.opts.transports = pollingFirst ? ["polling", "websocket"] : ["websocket", "polling"];
}

interface CreateSocketDeps {
  pollingFirstRef: RefObject<boolean>;
  authFailedRef: RefObject<boolean>;
  reconnectTimeoutRef: RefObject<NodeJS.Timeout | null>;
  stableTimeoutRef: RefObject<NodeJS.Timeout | null>;
  reconnectAttemptRef: RefObject<number>;
  currentDelayRef: RefObject<number>;
  isManualDisconnectRef: RefObject<boolean>;
  isMountedRef: RefObject<boolean>;
  optionsRef: RefObject<WebSocketOptions>;
  setState: SetWebSocketState;
  scheduleReconnect: () => void;
}

function createSocketConnection(deps: CreateSocketDeps, ioFn: typeof IoFn): AppSocket | null {
  const {
    pollingFirstRef,
    authFailedRef,
    reconnectTimeoutRef,
    stableTimeoutRef,
    reconnectAttemptRef,
    currentDelayRef,
    isManualDisconnectRef,
    isMountedRef,
    optionsRef,
    setState,
    scheduleReconnect,
  } = deps;
  if (typeof window === "undefined") return null;

  // production 缺後端位址不連線（同源無 /socket.io，
  // 連 localhost 只會無聲失效），明確警告一次。
  if (SOCKET_URL === null) {
    warnMissingBackendUrlOnce("WebSocket");
    return null;
  }

  console.log("[WebSocket] Creating new socket connection");

  const socket: AppSocket = ioFn(SOCKET_URL, {
    withCredentials: true,
    // websocket-first，但不加 tryAllTransports——engine.io
    // 6.6.4 的 _onError 只在 opening 階段失敗時 shift 到下一個 transport，
    // 黑洞 hang（不 error）等 timeout 直接整次失敗、退不了 polling；且退
    // polling 後該 session 的 transports 只剩 polling、不再 probe 升回
    // websocket，瞬斷的使用者會整段停在 polling。改由 connect_error 時
    // 依失敗的 transport 推導下次順序（見下方 handler）：websocket 被擋
    // 或 hang 逾時後下次重連 polling-first（連上後自動 probe 升回
    // websocket，被擋則留在 polling），polling 失敗（如 CORS 不符）則
    // 換回 websocket-first，不會把原本能用 websocket 的人鎖死在 polling。
    // server 未限制 transports（預設 polling+websocket），polling 可用；
    // 日後 backend 多實例時 polling 需要 sticky session。
    transports: pollingFirstRef.current ? ["polling", "websocket"] : ["websocket", "polling"],
    path: "/socket.io",
    // Disable built-in reconnection - we handle it ourselves
    // （reconnectionAttempts/Delay 等內建退避選項因此無作用）
    reconnection: false,
    // Manager 的整體 engine-open 逾時，不是 per-transport；auth token
    // 在 engine open 後才取，不在這 10 秒內（server connectTimeout 把關）
    timeout: 10000,
    // H1：socket token 只有 60 秒效期，每次（重）連線都要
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

    clearTimer(reconnectTimeoutRef);
    isManualDisconnectRef.current = false;

    // 退避不在 connect 當下歸零，等連線穩定 STABLE_CONNECTION_MS
    // 後才重置；期間斷線（例如 DB 故障被伺服器踢）會沿用並繼續加倍退避。
    clearTimer(stableTimeoutRef);
    stableTimeoutRef.current = setTimeout(() => {
      stableTimeoutRef.current = null;
      // 穩定窗到期時重新讀當下 transport（connect 當下 polling-first
      // 多半還沒 upgrade 完）；已升回 websocket 才還原 websocket-first，
      // 仍走 polling 表示 websocket 還是被擋，維持 polling-first。
      if (pollingFirstRef.current && socket.io.engine.transport.name === "websocket") {
        applyTransportOrder(pollingFirstRef, socket, false);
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
    }, STABLE_CONNECTION_MS);

    if (isMountedRef.current) {
      setState((prev) => ({
        ...prev,
        socket,
        connected: true,
        connecting: false,
      }));
    }

    optionsRef.current.onConnect?.(socket);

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

    optionsRef.current.onDisconnect?.(reason);

    // 內建 reconnection 已關閉，原本只對 server disconnect / transport
    // close / transport error 排程重連，"ping timeout"、"parse error" 等其他原因會讓即時
    // 推播無聲永久中斷。改成除了 "io client disconnect"（自己呼叫 disconnect）外一律重連。
    if (!isManualDisconnectRef.current && reason !== "io client disconnect") {
      scheduleReconnect();
    }
  });

  // Connection error
  socket.on("connect_error", (error) => {
    console.error("[WebSocket] Connection error:", error.message);

    // socket.active 區分失敗層級（真 client/server 實測）——
    // engine 層失敗（websocket 被擋、hang 逾時、polling 失敗）active=true；
    // namespace 層拒絕（io.use auth 失敗）socket.io-client 先 destroy 才
    // emit connect_error，active=false，不換邊（auth 失敗與 transport 無關，
    // 換邊只會讓下次先打 polling）。順序由失敗的 transport 推導而非
    // toggle：同一次失敗重複觸發結果相同，不需額外防護。
    const failedTransport = socket.io.engine?.transport?.name;
    if (socket.active && failedTransport) {
      applyTransportOrder(pollingFirstRef, socket, failedTransport === "websocket");
    }

    if (isMountedRef.current) {
      setState((prev) => ({
        ...prev,
        connected: false,
        connecting: false,
      }));
    }

    optionsRef.current.onError?.(error);

    // Schedule reconnect on connection error
    if (!isManualDisconnectRef.current) {
      scheduleReconnect();
    }
  });

  return socket;
}

interface StartConnectionDeps {
  socketRef: RefObject<AppSocket | null>;
  reconnectTimeoutRef: RefObject<NodeJS.Timeout | null>;
  stableTimeoutRef: RefObject<NodeJS.Timeout | null>;
  isManualDisconnectRef: RefObject<boolean>;
  authFailedRef: RefObject<boolean>;
  isMountedRef: RefObject<boolean>;
  connectGenerationRef: RefObject<number>;
  hasAttemptedConnectRef: RefObject<boolean>;
  optionsRef: RefObject<WebSocketOptions>;
  setState: SetWebSocketState;
  createSocket: (ioFn: typeof IoFn) => AppSocket | null;
  scheduleReconnect: () => void;
}

// 實際建立連線。publicConnect 為使用者/登入觸發的 connect()，
// 清 authFailed 旗標；退避計時器與前景事件觸發的重連保留旗標，
// 否則 401 停重連的保護會被自己的計時器繞過。
function startConnectionAttempt(deps: StartConnectionDeps, publicConnect: boolean): void {
  const {
    socketRef,
    reconnectTimeoutRef,
    stableTimeoutRef,
    isManualDisconnectRef,
    authFailedRef,
    isMountedRef,
    connectGenerationRef,
    hasAttemptedConnectRef,
    optionsRef,
    setState,
    createSocket,
    scheduleReconnect,
  } = deps;
  const generation = ++connectGenerationRef.current;
  hasAttemptedConnectRef.current = true;
  clearTimer(stableTimeoutRef);
  // Clean up existing socket
  if (socketRef.current) {
    socketRef.current.removeAllListeners();
    socketRef.current.disconnect();
    socketRef.current = null;
  }

  clearTimer(reconnectTimeoutRef);
  isManualDisconnectRef.current = false;
  if (publicConnect) {
    authFailedRef.current = false;
  }

  setState((prev) => ({
    ...prev,
    connecting: true,
  }));

  const establish = (ioFn: typeof IoFn) => {
    if (generation !== connectGenerationRef.current || !isMountedRef.current) {
      return;
    }
    const socket = createSocket(ioFn);
    if (socket) {
      socketRef.current = socket;
      setState((prev) => ({
        ...prev,
        socket,
      }));
    } else {
      // 無 socket（缺後端位址設定）不要永遠停在連線中
      setState((prev) => ({
        ...prev,
        connecting: false,
      }));
    }
  };

  if (cachedIo) {
    establish(cachedIo);
    return;
  }
  loadIo()
    .then(establish)
    .catch((error: unknown) => {
      if (generation !== connectGenerationRef.current || !isMountedRef.current) {
        return;
      }
      // chunk 載入失敗（部署後舊 chunk 失效等）比照連線失敗
      // 走退避重連並計入 maxRetries，不要停在 connecting 或
      // unhandled rejection；退避到期由計時器重新載入。
      console.error("[WebSocket] Failed to load socket.io-client:", error);
      optionsRef.current.onError?.(error instanceof Error ? error : new Error(String(error)));
      if (!isManualDisconnectRef.current) {
        scheduleReconnect();
      } else {
        setState((prev) => ({ ...prev, connecting: false }));
      }
    });
}

interface ForegroundReconnectDeps {
  socketRef: RefObject<AppSocket | null>;
  hasAttemptedConnectRef: RefObject<boolean>;
  isManualDisconnectRef: RefObject<boolean>;
  authFailedRef: RefObject<boolean>;
  startConnectionRef: RefObject<() => void>;
  resetReconnect: () => void;
}

// 分頁回到前景或網路恢復時，若 socket 未連線（例如退避到 30 秒或
// 已達 maxRetries 放棄），重置退避並立即重連，不要讓使用者等下一輪計時。
function useForegroundReconnect(deps: ForegroundReconnectDeps): void {
  const {
    socketRef,
    hasAttemptedConnectRef,
    isManualDisconnectRef,
    authFailedRef,
    startConnectionRef,
    resetReconnect,
  } = deps;
  useEffect(() => {
    if (typeof window === "undefined") return;

    const reconnectNowIfDisconnected = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const socket = socketRef.current;
      if (socket?.connected) return;
      if (!hasAttemptedConnectRef.current) return;
      if (isManualDisconnectRef.current || authFailedRef.current) return;

      console.log("[WebSocket] Page visible / back online, reconnecting now");
      resetReconnect();
      if (socket) {
        socket.connect();
      } else {
        // client chunk 載入失敗尚無 socket：前景/online 時重新載入，
        // 不可直接 return 讓即時推播停在退避計時器
        startConnectionRef.current();
      }
    };

    document.addEventListener("visibilitychange", reconnectNowIfDisconnected);
    window.addEventListener("online", reconnectNowIfDisconnected);
    return () => {
      document.removeEventListener("visibilitychange", reconnectNowIfDisconnected);
      window.removeEventListener("online", reconnectNowIfDisconnected);
    };
  }, [
    resetReconnect,
    socketRef,
    hasAttemptedConnectRef,
    isManualDisconnectRef,
    authFailedRef,
    startConnectionRef,
  ]);
}

interface DisconnectDeps {
  socketRef: RefObject<AppSocket | null>;
  reconnectTimeoutRef: RefObject<NodeJS.Timeout | null>;
  stableTimeoutRef: RefObject<NodeJS.Timeout | null>;
  reconnectAttemptRef: RefObject<number>;
  currentDelayRef: RefObject<number>;
  isManualDisconnectRef: RefObject<boolean>;
  connectGenerationRef: RefObject<number>;
  setState: SetWebSocketState;
}

function disconnectSocket(deps: DisconnectDeps): void {
  const {
    socketRef,
    reconnectTimeoutRef,
    stableTimeoutRef,
    reconnectAttemptRef,
    currentDelayRef,
    isManualDisconnectRef,
    connectGenerationRef,
    setState,
  } = deps;
  console.log("[WebSocket] Manual disconnect requested");
  connectGenerationRef.current += 1;
  isManualDisconnectRef.current = true;
  clearTimer(stableTimeoutRef);
  clearTimer(reconnectTimeoutRef);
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
}

export function useWebSocket(options: WebSocketOptions = {}): WebSocketState & WebSocketActions {
  const { autoConnect = true } = options;

  const [state, setState] = useState<WebSocketState>({
    socket: null,
    connected: false,
    connecting: false,
    reconnectAttempt: 0,
    nextReconnectDelay: INITIAL_DELAY_MS,
  });

  const socketRef = useRef<AppSocket | null>(null);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const stableTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectAttemptRef = useRef(0);
  const currentDelayRef = useRef(INITIAL_DELAY_MS);
  const isManualDisconnectRef = useRef(false);
  // socket token 401（refresh 後仍失效）就停止重連，connect() 清旗標恢復
  const authFailedRef = useRef(false);
  // transport 順序狀態放 hook 層，connect() 重建 socket 時沿用
  const pollingFirstRef = useRef(false);
  const isMountedRef = useRef(true);
  const isInitializedRef = useRef(false);
  // client chunk 非同步載入競態防護：世代已變就丟棄、不建 socket
  const connectGenerationRef = useRef(0);
  // 未曾嘗試連線時前景/online 事件不可自行啟動
  const hasAttemptedConnectRef = useRef(false);
  // 計時器回呼以 ref 轉接 startConnection，避免 useCallback 循環相依
  const startConnectionRef = useRef<() => void>(() => {});

  // 回呼/maxRetries 合一存 optionsRef，每次 commit 後更新
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const resetReconnect = useCallback(() => {
    clearTimer(reconnectTimeoutRef);
    reconnectAttemptRef.current = 0;
    currentDelayRef.current = INITIAL_DELAY_MS;
    if (isMountedRef.current) {
      setState((prev) => ({
        ...prev,
        reconnectAttempt: 0,
        nextReconnectDelay: INITIAL_DELAY_MS,
      }));
    }
  }, []);

  const scheduleReconnect = useCallback(() => {
    scheduleReconnectAttempt({
      socketRef,
      reconnectTimeoutRef,
      reconnectAttemptRef,
      currentDelayRef,
      isManualDisconnectRef,
      authFailedRef,
      isMountedRef,
      optionsRef,
      setState,
      reconnectWithoutSocket: () => startConnectionRef.current(),
    });
  }, []);

  const createSocket = useCallback(
    (ioFn: typeof IoFn) => {
      return createSocketConnection(
        {
          pollingFirstRef,
          authFailedRef,
          reconnectTimeoutRef,
          stableTimeoutRef,
          reconnectAttemptRef,
          currentDelayRef,
          isManualDisconnectRef,
          isMountedRef,
          optionsRef,
          setState,
          scheduleReconnect,
        },
        ioFn
      );
    },
    [scheduleReconnect]
  );

  const startConnection = useCallback(
    (publicConnect: boolean) => {
      startConnectionAttempt(
        {
          socketRef,
          reconnectTimeoutRef,
          stableTimeoutRef,
          isManualDisconnectRef,
          authFailedRef,
          isMountedRef,
          connectGenerationRef,
          hasAttemptedConnectRef,
          optionsRef,
          setState,
          createSocket,
          scheduleReconnect,
        },
        publicConnect
      );
    },
    [createSocket, scheduleReconnect]
  );

  useEffect(() => {
    startConnectionRef.current = () => startConnection(false);
  }, [startConnection]);

  const connect = useCallback(() => {
    startConnection(true);
  }, [startConnection]);

  const disconnect = useCallback(() => {
    disconnectSocket({
      socketRef,
      reconnectTimeoutRef,
      stableTimeoutRef,
      reconnectAttemptRef,
      currentDelayRef,
      isManualDisconnectRef,
      connectGenerationRef,
      setState,
    });
  }, []);

  useForegroundReconnect({
    socketRef,
    hasAttemptedConnectRef,
    isManualDisconnectRef,
    authFailedRef,
    startConnectionRef,
    resetReconnect,
  });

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
      connectGenerationRef.current += 1;
      clearTimer(stableTimeoutRef);
      clearTimer(reconnectTimeoutRef);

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
