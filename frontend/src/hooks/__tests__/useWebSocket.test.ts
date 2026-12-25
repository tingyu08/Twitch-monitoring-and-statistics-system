/**
 * useWebSocket 重連行為
 * 第 6 輪審查 DB：內建 reconnection 關閉，除了 "io client disconnect" 外的斷線原因
 * （含 "ping timeout"）都要排程重連；分頁回到前景或網路恢復時未連線要重置退避並立即重連。
 * 第 6 輪審查 YW：connect_error 依失敗的 transport 推導下次順序（websocket 失敗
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
  // YW：socket.io-client 的 active——engine 層失敗 true、namespace 拒絕 false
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
  return socket;
}

jest.mock("socket.io-client", () => ({
  io: jest.fn(() => fakeSocket),
}));

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: jest.fn().mockResolvedValue({ token: "t" }),
}));

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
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

  function connectThenDisconnect(reason: string) {
    const onReconnecting = jest.fn();
    const hook = renderHook(() => useWebSocket({ onReconnecting }));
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

  it.each(["ping timeout", "parse error", "transport close", "io server disconnect"])(
    "schedules a reconnect after disconnect reason %s",
    (reason) => {
      const { onReconnecting } = connectThenDisconnect(reason);
      expect(onReconnecting).toHaveBeenCalledWith(1, 1000);

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    }
  );

  it("does not reconnect after io client disconnect", () => {
    const { onReconnecting } = connectThenDisconnect("io client disconnect");
    expect(onReconnecting).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("resets backoff and reconnects immediately when the page becomes visible", () => {
    const { hook } = connectThenDisconnect("ping timeout");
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

  it("reconnects on the online event, but not while hidden or already connected", () => {
    connectThenDisconnect("transport close");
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

  it("does not reconnect on visibility change after a manual disconnect", () => {
    const { hook } = connectThenDisconnect("transport close");
    act(() => {
      hook.result.current.disconnect();
    });
    fakeSocket.connect.mockClear();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });
  // 第 6 輪審查 DH：DB 故障時伺服器 connect 後立刻踢線，退避不可在 connect 當下歸零
  it("keeps backing off when the server kicks the socket right after connect", () => {
    const onReconnecting = jest.fn();
    renderHook(() => useWebSocket({ onReconnecting }));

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

  it("resets backoff only after the connection stays up for the stable window", () => {
    const { hook, onReconnecting } = connectThenDisconnect("transport close");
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

  // 第 6 輪審查 YW：transport 順序依失敗的 transport 推導，不用
  // tryAllTransports（hang 退不了、退 polling 後整段停在 polling）
  it("starts websocket-first with built-in reconnection off and auth as a function", () => {
    renderHook(() => useWebSocket());
    const opts = mockIo.mock.calls[0][1];
    expect(opts.transports).toEqual(["websocket", "polling"]);
    expect(opts.reconnection).toBe(false);
    expect(typeof opts.auth).toBe("function");
  });

  it("swaps to polling-first after a websocket connect_error and back after polling fails", () => {
    renderHook(() => useWebSocket());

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

  it("does not swap order on a namespace auth rejection (active=false)", () => {
    renderHook(() => useWebSocket());
    act(() => {
      fakeSocket.active = false;
      fakeSocket.io.engine.transport.name = "websocket";
      fakeSocket.emitLocal("connect_error", new Error("missing socket token"));
    });
    expect(fakeSocket.io.opts.transports).toEqual(["websocket", "polling"]);
  });

  it("still swaps when the failed attempt was started by the backoff timer", () => {
    connectThenDisconnect("transport close");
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

  it("keeps polling-first when connect() rebuilds the socket", () => {
    const hook = renderHook(() => useWebSocket());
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

  it("restores websocket-first only after a stable window on websocket", () => {
    renderHook(() => useWebSocket());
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

  it("keeps polling-first after a stable window still on polling, and if it drops early", () => {
    renderHook(() => useWebSocket());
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
});
