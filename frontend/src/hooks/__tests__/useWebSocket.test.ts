/**
 * useWebSocket 重連行為
 * 第 6 輪審查 DB：內建 reconnection 關閉，除了 "io client disconnect" 外的斷線原因
 * （含 "ping timeout"）都要排程重連；分頁回到前景或網路恢復時未連線要重置退避並立即重連。
 */
import { act, renderHook } from "@testing-library/react";

import { useWebSocket } from "../useWebSocket";

type Handler = (...args: unknown[]) => void;

interface FakeSocket {
  connected: boolean;
  id: string;
  handlers: Record<string, Handler>;
  on: jest.Mock;
  connect: jest.Mock;
  disconnect: jest.Mock;
  removeAllListeners: jest.Mock;
  io: { engine: { transport: { name: string }; on: jest.Mock } };
  emitLocal: (event: string, ...args: unknown[]) => void;
}

let fakeSocket: FakeSocket;

function makeFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    connected: false,
    id: "sock-1",
    handlers: {},
    on: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
    removeAllListeners: jest.fn(),
    io: { engine: { transport: { name: "websocket" }, on: jest.fn() } },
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
});
