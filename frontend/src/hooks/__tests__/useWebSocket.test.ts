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
});
