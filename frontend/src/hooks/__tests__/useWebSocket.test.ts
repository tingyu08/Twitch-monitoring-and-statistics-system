/**
 * useWebSocket 重連行為
 * 內建 reconnection 關閉，除了 "io client disconnect" 外的斷線原因
 * （含 "ping timeout"）都要排程重連；分頁回到前景或網路恢復時未連線要重置退避並立即重連。
 * connect_error 依失敗的 transport 推導下次順序（websocket 失敗
 * 換 polling-first、polling 失敗換回），namespace auth 拒絕（active=false）不換邊。
 */
import { act, renderHook } from "@testing-library/react";
import { io } from "socket.io-client";

import { httpClient } from "@/lib/api/httpClient";

import { useWebSocket } from "../useWebSocket";

const mockIo = io as jest.Mock;
const mockHttpClient = httpClient as jest.Mock;

type Handler = (...args: unknown[]) => void;

interface FakeSocket {
  connected: boolean;
  // socket.io-client 的 active——engine 層失敗 true、namespace 拒絕 false
  active: boolean;
  id: string;
  handlers: Record<string, Handler>;
  on: jest.Mock;
  connect: jest.Mock;
  disconnect: jest.Mock;
  removeAllListeners: jest.Mock;
  io: {
    opts: { transports?: string[] };
    engine: { transport: { name: string }; on: jest.Mock };
  };
  emitLocal: (event: string, ...args: unknown[]) => void;
}

let fakeSocket: FakeSocket;

function makeFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    connected: false,
    active: true,
    id: "sock-1",
    handlers: {},
    on: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
    removeAllListeners: jest.fn(),
    io: {
      opts: { transports: ["websocket", "polling"] },
      engine: { transport: { name: "websocket" }, on: jest.fn() },
    },
    emitLocal: (event, ...args) => socket.handlers[event]?.(...args),
  };
  socket.on.mockImplementation((event: string, handler: Handler) => {
    socket.handlers[event] = handler;
    return socket;
  });
  // 比照真 client——removeAllListeners 後事件不再觸發 handler，
  // 連線中 disconnect() 同步發 "io client disconnect"
  socket.removeAllListeners.mockImplementation(() => {
    socket.handlers = {};
    return socket;
  });
  socket.disconnect.mockImplementation(() => {
    if (socket.connected) {
      socket.connected = false;
      socket.emitLocal("disconnect", "io client disconnect");
    }
    return socket;
  });
  return socket;
}

// io 以 getter 暴露，mockIoLoadFailures > 0 時存取即拋錯，
// 模擬 client chunk 載入失敗（動態 import 的 then 讀 mod.io 時觸發）
var mockIoLoadFailures = 0;
jest.mock("socket.io-client", () => {
  const ioFn = jest.fn(() => fakeSocket);
  return {
    get io() {
      if (mockIoLoadFailures > 0) {
        mockIoLoadFailures -= 1;
        throw new Error("chunk load failed");
      }
      return ioFn;
    },
  };
});

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: jest.fn().mockResolvedValue({ token: "t" }),
}));

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

// socket.io-client 改連線時動態載入，首次 connect 為非同步；
// 載入完成後 io 快取在模組變數，後續 connect 同步。render 後先
// flush microtask 讓 socket 建立，再 emit 事件。
async function flushIoLoad() {
  await act(async () => {});
}

describe("useWebSocket reconnection", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fakeSocket = makeFakeSocket();
    mockIo.mockClear();
    mockHttpClient.mockReset();
    mockHttpClient.mockResolvedValue({ token: "t" });
    setVisibility("visible");
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function connectThenDisconnect(reason: string) {
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    act(() => {
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", reason);
    });
    return { hook, onReconnecting };
  }

  it("client chunk 載入失敗走退避重連，計時到期重新載入", async () => {
    // 須為本檔第一個連線測試：io 載入成功後快取在模組變數，
    // 之後不再走動態 import，無法再模擬載入失敗
    mockIoLoadFailures = 1;
    const onReconnecting = jest.fn();
    const onError = jest.fn();
    const hook = renderHook(() => useWebSocket({ onReconnecting, onError }));
    await flushIoLoad();
    // 載入失敗不卡 connecting、不拋 unhandled rejection，排退避重連
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onReconnecting).toHaveBeenCalledWith(1, 1000);
    expect(hook.result.current.socket).toBeNull();
    expect(hook.result.current.connecting).toBe(true);

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    await flushIoLoad();
    expect(mockIo).toHaveBeenCalledTimes(1);
    expect(hook.result.current.socket).toBe(fakeSocket);
    hook.unmount();
  });

  it.each(["ping timeout", "parse error", "transport close", "io server disconnect"])(
    "schedules a reconnect after disconnect reason %s",
    async (reason) => {
      const { onReconnecting } = await connectThenDisconnect(reason);
      expect(onReconnecting).toHaveBeenCalledWith(1, 1000);

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    }
  );

  it("does not reconnect after io client disconnect", async () => {
    const { onReconnecting } = await connectThenDisconnect("io client disconnect");
    expect(onReconnecting).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("resets backoff and reconnects immediately when the page becomes visible", async () => {
    const { hook } = await connectThenDisconnect("ping timeout");
    // 讓退避累積：連續兩次失敗後下一次延遲是 4 秒
    act(() => {
      jest.advanceTimersByTime(1000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(2000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(hook.result.current.nextReconnectDelay).toBe(4000);
    fakeSocket.connect.mockClear();

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    expect(hook.result.current.reconnectAttempt).toBe(0);
    expect(hook.result.current.nextReconnectDelay).toBe(1000);

    // 舊的 4 秒排程已清掉，不會再多觸發一次
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it("reconnects on the online event, but not while hidden or already connected", async () => {
    await connectThenDisconnect("transport close");
    fakeSocket.connect.mockClear();

    setVisibility("hidden");
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    setVisibility("visible");
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);

    fakeSocket.connected = true;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it("does not reconnect on visibility change after a manual disconnect", async () => {
    const { hook } = await connectThenDisconnect("transport close");
    act(() => {
      hook.result.current.disconnect();
    });
    fakeSocket.connect.mockClear();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });
  // DB 故障時伺服器 connect 後立刻踢線，退避不可在 connect 當下歸零
  it("keeps backing off when the server kicks the socket right after connect", async () => {
    const onReconnecting = jest.fn();
    renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();

    const kickCycle = () => {
      act(() => {
        fakeSocket.connected = true;
        fakeSocket.emitLocal("connect");
      });
      act(() => {
        fakeSocket.connected = false;
        fakeSocket.emitLocal("disconnect", "io server disconnect");
      });
    };

    kickCycle();
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    kickCycle();
    act(() => {
      jest.advanceTimersByTime(2000);
    });
    kickCycle();

    expect(onReconnecting.mock.calls.map(([, delay]) => delay)).toEqual([1000, 2000, 4000]);
  });

  it("resets backoff only after the connection stays up for the stable window", async () => {
    const { hook, onReconnecting } = await connectThenDisconnect("transport close");
    act(() => {
      jest.advanceTimersByTime(1000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(hook.result.current.nextReconnectDelay).toBe(2000);

    act(() => {
      jest.advanceTimersByTime(2000);
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    // 剛連上：尚未重置
    act(() => {
      jest.advanceTimersByTime(14_000);
    });
    expect(hook.result.current.reconnectAttempt).toBe(2);

    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(hook.result.current.reconnectAttempt).toBe(0);
    expect(hook.result.current.nextReconnectDelay).toBe(1000);

    onReconnecting.mockClear();
    act(() => {
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", "transport close");
    });
    expect(onReconnecting).toHaveBeenCalledWith(1, 1000);
  });

  // transport 順序依失敗的 transport 推導，不用
  // tryAllTransports（hang 退不了、退 polling 後整段停在 polling）
  it("starts websocket-first with built-in reconnection off and auth as a function", async () => {
    renderHook(() => useWebSocket());
    await flushIoLoad();
    const opts = mockIo.mock.calls[0][1];
    expect(opts.transports).toEqual(["websocket", "polling"]);
    expect(opts.reconnection).toBe(false);
    expect(typeof opts.auth).toBe("function");
  });

  it("swaps to polling-first after a websocket connect_error and back after polling fails", async () => {
    renderHook(() => useWebSocket());
    await flushIoLoad();

    act(() => {
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.active = true;
      fakeSocket.emitLocal("connect_error", new Error("websocket error"));
    });
    expect(fakeSocket.io.opts.transports).toEqual(["polling", "websocket"]);

    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);

    // polling 也失敗（例如 CORS 不符）要換回 websocket-first，不鎖死
    act(() => {
      fakeSocket.io.engine.transport.name = "polling";
      fakeSocket.emitLocal("connect_error", new Error("xhr poll error"));
    });
    expect(fakeSocket.io.opts.transports).toEqual(["websocket", "polling"]);
  });

  it("does not swap order on a namespace auth rejection (active=false)", async () => {
    renderHook(() => useWebSocket());
    await flushIoLoad();
    act(() => {
      fakeSocket.active = false;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("missing socket token"));
    });
    expect(fakeSocket.io.opts.transports).toEqual(["websocket", "polling"]);
  });

  it("still swaps when the failed attempt was started by the backoff timer", async () => {
    await connectThenDisconnect("transport close");
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    act(() => {
      fakeSocket.active = true;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("timeout"));
    });
    expect(fakeSocket.io.opts.transports).toEqual(["polling", "websocket"]);
  });

  it("keeps polling-first when connect() rebuilds the socket", async () => {
    const hook = renderHook(() => useWebSocket());
    await flushIoLoad();
    act(() => {
      fakeSocket.active = true;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("websocket error"));
    });
    act(() => {
      hook.result.current.connect();
    });
    const lastOpts = mockIo.mock.calls[mockIo.mock.calls.length - 1][1];
    expect(lastOpts.transports).toEqual(["polling", "websocket"]);
  });

  it("restores websocket-first only after a stable window on websocket", async () => {
    renderHook(() => useWebSocket());
    await flushIoLoad();
    act(() => {
      fakeSocket.active = true;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("websocket error"));
      jest.advanceTimersByTime(1000);
      // polling 連上後 upgrade 回 websocket
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    // 未滿穩定窗不還原
    act(() => {
      jest.advanceTimersByTime(14_000);
    });
    expect(fakeSocket.io.opts.transports).toEqual(["polling", "websocket"]);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(fakeSocket.io.opts.transports).toEqual(["websocket", "polling"]);
  });

  it("keeps polling-first after a stable window still on polling, and if it drops early", async () => {
    renderHook(() => useWebSocket());
    await flushIoLoad();
    act(() => {
      fakeSocket.active = true;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("websocket error"));
      jest.advanceTimersByTime(1000);
      fakeSocket.io.engine.transport.name = "polling";
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
      jest.advanceTimersByTime(15_000);
    });
    expect(fakeSocket.io.opts.transports).toEqual(["polling", "websocket"]);

    // 未滿穩定窗就斷線也不還原
    act(() => {
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", "transport close");
      jest.advanceTimersByTime(1000);
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
      jest.advanceTimersByTime(14_000);
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", "transport close");
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.io.opts.transports).toEqual(["polling", "websocket"]);
  });

  it("stops reconnecting after a 401 socket token, until connect() is called again", async () => {
    mockHttpClient.mockRejectedValueOnce({ status: 401 });
    const hook = renderHook(() => useWebSocket());
    await flushIoLoad();
    const opts = mockIo.mock.calls[0][1];
    const authCb = jest.fn();
    await act(async () => {
      opts.auth(authCb);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(authCb).toHaveBeenCalledWith({});

    act(() => {
      fakeSocket.active = false;
      fakeSocket.emitLocal("connect_error", new Error("missing socket token"));
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    // 回到前景也不重連（authFailed 擋住）
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    // 重新登入時 SocketProvider 呼叫 connect() 恢復
    act(() => {
      hook.result.current.connect();
    });
    fakeSocket.connect.mockClear();
    act(() => {
      fakeSocket.active = true;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("websocket error"));
      jest.advanceTimersByTime(1000);
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  // ---- AAT 特徵測試：拆分前先鎖住既有語意 ----
  it("autoConnect=false 不建 socket，前景事件不動作，connect() 後才建且 connecting/socket 先就緒", async () => {
    const hook = renderHook(() => useWebSocket({ autoConnect: false }));
    expect(mockIo).not.toHaveBeenCalled();
    expect(hook.result.current.socket).toBeNull();
    expect(hook.result.current.connecting).toBe(false);

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
    });
    expect(mockIo).not.toHaveBeenCalled();

    act(() => {
      hook.result.current.connect();
    });
    // 首次 connect 需等 client chunk 載入，connecting 先就緒
    expect(hook.result.current.connecting).toBe(true);
    await flushIoLoad();
    expect(mockIo).toHaveBeenCalledTimes(1);
    // 連上之前 state.socket 已是新 socket、connecting=true（SocketProvider 靠它掛 listener）
    expect(hook.result.current.socket).toBe(fakeSocket);
    expect(hook.result.current.connecting).toBe(true);
    expect(hook.result.current.connected).toBe(false);
  });

  it("maxRetries 耗盡呼叫 onMaxRetriesReached 且不再排程，resetReconnect 後可再排", async () => {
    const onReconnecting = jest.fn();
    const onMaxRetriesReached = jest.fn();
    const hook = renderHook(() =>
      useWebSocket({ maxRetries: 2, onReconnecting, onMaxRetriesReached })
    );
    await flushIoLoad();
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(1000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(2000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onReconnecting.mock.calls).toEqual([
      [1, 1000],
      [2, 2000],
    ]);
    expect(onMaxRetriesReached).toHaveBeenCalledTimes(1);
    expect(hook.result.current.connecting).toBe(false);
    fakeSocket.connect.mockClear();
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    // 耗盡後每次再觸發排程都會再呼叫 onMaxRetriesReached（非只一次）
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onMaxRetriesReached).toHaveBeenCalledTimes(2);

    act(() => {
      hook.result.current.resetReconnect();
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onReconnecting).toHaveBeenLastCalledWith(1, 1000);
  });

  it("maxRetries=0 第一次失敗就呼叫 onMaxRetriesReached 不排程", async () => {
    const onReconnecting = jest.fn();
    const onMaxRetriesReached = jest.fn();
    renderHook(() => useWebSocket({ maxRetries: 0, onReconnecting, onMaxRetriesReached }));
    await flushIoLoad();
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(60_000);
    });
    expect(onMaxRetriesReached).toHaveBeenCalledTimes(1);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("退避序列 1/2/4/8/16/30/30 秒封頂", async () => {
    const onReconnecting = jest.fn();
    renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      act(() => {
        fakeSocket.emitLocal("connect_error", new Error("down"));
        jest.advanceTimersByTime(delay);
      });
    }
    expect(onReconnecting.mock.calls.map(([, d]) => d)).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
    expect(onReconnecting.mock.calls.map(([a]) => a)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("disconnect 與 connect_error 接連觸發只留一個計時器、計時從第二個事件重算", async () => {
    const { onReconnecting } = await connectThenDisconnect("transport close");
    act(() => {
      jest.advanceTimersByTime(500);
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onReconnecting.mock.calls).toEqual([
      [1, 1000],
      [1, 1000],
    ]);
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it("手動 disconnect 取消待重連並歸零狀態，之後 connect() 恢復排程", async () => {
    const { hook, onReconnecting } = await connectThenDisconnect("transport close");
    act(() => {
      hook.result.current.disconnect();
    });
    expect(hook.result.current.connected).toBe(false);
    expect(hook.result.current.connecting).toBe(false);
    expect(hook.result.current.reconnectAttempt).toBe(0);
    expect(hook.result.current.nextReconnectDelay).toBe(1000);
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    act(() => {
      hook.result.current.connect();
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onReconnecting).toHaveBeenLastCalledWith(1, 1000);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it("連線中手動 disconnect 收到 io client disconnect 且不重連", async () => {
    const onDisconnect = jest.fn();
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onDisconnect, onReconnecting }));
    await flushIoLoad();
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    act(() => {
      hook.result.current.disconnect();
    });
    expect(onDisconnect).toHaveBeenCalledWith("io client disconnect");
    expect(onReconnecting).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("connect() 重建先 removeAllListeners 再 disconnect 舊 socket，不觸發 onDisconnect", async () => {
    const onDisconnect = jest.fn();
    const hook = renderHook(() => useWebSocket({ onDisconnect }));
    await flushIoLoad();
    const oldSocket = fakeSocket;
    act(() => {
      oldSocket.connected = true;
      oldSocket.emitLocal("connect");
    });
    const newSocket = makeFakeSocket();
    mockIo.mockImplementationOnce(() => newSocket);
    act(() => {
      hook.result.current.connect();
    });
    expect(oldSocket.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(oldSocket.disconnect).toHaveBeenCalledTimes(1);
    expect(oldSocket.removeAllListeners.mock.invocationCallOrder[0]).toBeLessThan(
      oldSocket.disconnect.mock.invocationCallOrder[0]!
    );
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(hook.result.current.socket).toBe(newSocket);
    expect(hook.result.current.connecting).toBe(true);
  });

  it("auth 成功 cb 帶 token，非 401 失敗 cb 空物件且仍排重連", async () => {
    const onReconnecting = jest.fn();
    renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();
    const opts = mockIo.mock.calls[0][1];
    const okCb = jest.fn();
    await act(async () => {
      opts.auth(okCb);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(okCb).toHaveBeenCalledWith({ token: "t" });

    mockHttpClient.mockRejectedValueOnce({ status: 500 });
    const failCb = jest.fn();
    await act(async () => {
      opts.auth(failCb);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(failCb).toHaveBeenCalledWith({});
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(1000);
    });
    expect(onReconnecting).toHaveBeenCalledWith(1, 1000);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it("401 後 disconnect 事件只通知 onDisconnect 不排程，connecting=false", async () => {
    mockHttpClient.mockRejectedValueOnce({ status: 401 });
    const onDisconnect = jest.fn();
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onDisconnect, onReconnecting }));
    await flushIoLoad();
    const opts = mockIo.mock.calls[0][1];
    await act(async () => {
      opts.auth(jest.fn());
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      fakeSocket.emitLocal("disconnect", "io server disconnect");
      jest.advanceTimersByTime(60_000);
    });
    expect(onDisconnect).toHaveBeenCalledWith("io server disconnect");
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(fakeSocket.connect).not.toHaveBeenCalled();
    expect(hook.result.current.connecting).toBe(false);
  });

  it("rerender 換新回呼/maxRetries 後用新的，action 身分不變且 io 只呼叫一次", async () => {
    const first = {
      onConnect: jest.fn(),
      onDisconnect: jest.fn(),
      onError: jest.fn(),
      onReconnecting: jest.fn(),
      onMaxRetriesReached: jest.fn(),
    };
    const second = {
      onConnect: jest.fn(),
      onDisconnect: jest.fn(),
      onError: jest.fn(),
      onReconnecting: jest.fn(),
      onMaxRetriesReached: jest.fn(),
    };
    const hook = renderHook(
      (props: typeof first & { maxRetries?: number }) => useWebSocket(props),
      {
        initialProps: { ...first } as typeof first & { maxRetries?: number },
      }
    );
    await flushIoLoad();
    const actions = {
      connect: hook.result.current.connect,
      disconnect: hook.result.current.disconnect,
      resetReconnect: hook.result.current.resetReconnect,
    };

    hook.rerender({ ...second });
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(second.onError).toHaveBeenCalledTimes(1);
    expect(first.onError).not.toHaveBeenCalled();
    expect(second.onReconnecting).toHaveBeenCalledWith(1, 1000);
    expect(first.onReconnecting).not.toHaveBeenCalled();

    hook.rerender({ ...second, maxRetries: 0 });
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    expect(second.onConnect).toHaveBeenCalledWith(fakeSocket);
    expect(first.onConnect).not.toHaveBeenCalled();
    act(() => {
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", "transport close");
    });
    expect(second.onDisconnect).toHaveBeenCalledWith("transport close");
    expect(first.onDisconnect).not.toHaveBeenCalled();
    expect(second.onMaxRetriesReached).toHaveBeenCalledTimes(1);
    expect(first.onMaxRetriesReached).not.toHaveBeenCalled();

    expect(hook.result.current.connect).toBe(actions.connect);
    expect(hook.result.current.disconnect).toBe(actions.disconnect);
    expect(hook.result.current.resetReconnect).toBe(actions.resetReconnect);
    expect(mockIo).toHaveBeenCalledTimes(1);
  });

  it("connect 事件取消待觸發的重連計時器", async () => {
    await connectThenDisconnect("transport close");
    act(() => {
      jest.advanceTimersByTime(500);
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("connect() 取消待重連與穩定計時器但不重置退避", async () => {
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(1000);
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(hook.result.current.reconnectAttempt).toBe(2);
    // 連上排穩定計時器，10 秒後 connect() 重建：舊穩定計時器不可在 15 秒時歸零退避
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
      jest.advanceTimersByTime(10_000);
    });
    act(() => {
      hook.result.current.connect();
      jest.advanceTimersByTime(10_000);
    });
    expect(hook.result.current.reconnectAttempt).toBe(2);
    // 退避未重置：attemptRef 只在計時器觸發時更新（現為 1），下一次排程仍是 attempt 2 / delay 2000
    act(() => {
      fakeSocket.emitLocal("connect_error", new Error("down"));
    });
    expect(onReconnecting).toHaveBeenLastCalledWith(2, 2000);
  });

  it("resetReconnect 取消待重連並歸零，connecting 維持 true", async () => {
    const { hook } = await connectThenDisconnect("transport close");
    expect(hook.result.current.connecting).toBe(true);
    act(() => {
      hook.result.current.resetReconnect();
    });
    expect(hook.result.current.reconnectAttempt).toBe(0);
    expect(hook.result.current.nextReconnectDelay).toBe(1000);
    expect(hook.result.current.connecting).toBe(true);
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("unmount 清計時器與 listener，之後事件不排程", async () => {
    const { hook, onReconnecting } = await connectThenDisconnect("transport close");
    hook.unmount();
    expect(fakeSocket.removeAllListeners).toHaveBeenCalled();
    expect(fakeSocket.disconnect).toHaveBeenCalled();
    onReconnecting.mockClear();
    act(() => {
      fakeSocket.emitLocal("disconnect", "transport close");
      document.dispatchEvent(new Event("visibilitychange"));
      jest.advanceTimersByTime(60_000);
    });
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("狀態轉換：connecting/connected 旗標隨 connect/disconnect/排程變化", async () => {
    const hook = renderHook(() => useWebSocket());
    await flushIoLoad();
    expect(hook.result.current.connecting).toBe(true);
    expect(hook.result.current.connected).toBe(false);
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
    });
    expect(hook.result.current.connected).toBe(true);
    expect(hook.result.current.connecting).toBe(false);
    act(() => {
      fakeSocket.connected = false;
      fakeSocket.emitLocal("disconnect", "transport close");
    });
    expect(hook.result.current.connected).toBe(false);
    // 已排程重連中 connecting 回到 true
    expect(hook.result.current.connecting).toBe(true);
  });

  it("手動 disconnect 後 connect_error 不排程", async () => {
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onReconnecting }));
    await flushIoLoad();
    act(() => {
      fakeSocket.connected = true;
      fakeSocket.emitLocal("connect");
      hook.result.current.disconnect();
      fakeSocket.emitLocal("connect_error", new Error("down"));
      jest.advanceTimersByTime(60_000);
    });
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });
});
