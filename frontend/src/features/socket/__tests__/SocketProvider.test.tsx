import React from "react";
import { act, render } from "@testing-library/react";

import { useSocket } from "@/lib/socket";

import { SocketProvider } from "../SocketProvider";

const mockEmit = jest.fn();
const mockSocket = { connected: true, emit: mockEmit, on: jest.fn(), off: jest.fn() };
let capturedOnConnect: ((socket: typeof mockSocket) => void) | undefined;

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({ user: null }),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

jest.mock("@/hooks/useWebSocket", () => ({
  useWebSocket: (options: { onConnect?: (socket: typeof mockSocket) => void }) => {
    capturedOnConnect = options.onConnect;
    return {
      socket: mockSocket,
      connected: true,
      reconnectAttempt: 0,
      connect: jest.fn(),
      disconnect: jest.fn(),
    };
  },
}));

describe("SocketProvider", () => {
  const holder: { api: ReturnType<typeof useSocket> | null } = { api: null };

  function Consumer() {
    const value = useSocket();
    React.useEffect(() => {
      holder.api = value;
    });
    return null;
  }

  beforeEach(() => {
    mockEmit.mockClear();
    holder.api = null;
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 第 6 輪審查 CQ：client 端自行限制 50 個 channel 房間，重連時也只重送這 50 個。
  it("caps tracked channel rooms at 50 and frees slots on leave", () => {
    render(
      <SocketProvider>
        <Consumer />
      </SocketProvider>
    );

    act(() => {
      for (let i = 0; i < 80; i += 1) holder.api!.joinChannel(`ch-${i}`);
    });
    const joinEmits = () => mockEmit.mock.calls.filter(([event]) => event === "join-channel");
    expect(joinEmits()).toHaveLength(50);
    expect(mockEmit).not.toHaveBeenCalledWith("join-channel", "ch-50");

    act(() => {
      holder.api!.leaveChannel("ch-0");
      holder.api!.joinChannel("ch-50");
    });
    expect(mockEmit).toHaveBeenCalledWith("leave-channel", "ch-0");
    expect(mockEmit).toHaveBeenCalledWith("join-channel", "ch-50");

    mockEmit.mockClear();
    act(() => {
      capturedOnConnect?.(mockSocket);
    });
    expect(joinEmits()).toHaveLength(50);
    expect(mockEmit).not.toHaveBeenCalledWith("join-channel", "ch-0");
  });

  // 第 6 輪審查 CX：熱度 toast 不得顯示任何聊天訊息內容（即使舊版 payload 夾帶 message）。
  it("shows chat heat toast without any chat message description", () => {
    const { toast } = jest.requireMock("sonner") as { toast: { warning: jest.Mock } };
    toast.warning.mockClear();

    render(
      <SocketProvider>
        <Consumer />
      </SocketProvider>
    );

    const heatCalls = mockSocket.on.mock.calls.filter(([event]) => event === "chat.heat");
    const handler = heatCalls[heatCalls.length - 1]?.[1] as (data: unknown) => void;
    expect(handler).toBeDefined();

    act(() => {
      handler({ channelId: "c1", channelName: "demo", heatLevel: 60, message: "secret text" });
    });

    expect(toast.warning).toHaveBeenCalledTimes(1);
    const [title, options] = toast.warning.mock.calls[0];
    expect(title).toContain("demo");
    expect(title).toContain("60+");
    expect(title).not.toContain("secret text");
    expect(options).not.toHaveProperty("description");
    expect(JSON.stringify(options)).not.toContain("secret text");
  });

  // 第 6 輪審查 EK：後端防抖擋下的開台以 notify:false 推送，只同步狀態不跳 toast。
  it("skips the stream.online toast when notify is false", () => {
    const { toast } = jest.requireMock("sonner") as { toast: { success: jest.Mock } };
    toast.success.mockClear();

    render(
      <SocketProvider>
        <Consumer />
      </SocketProvider>
    );

    const onlineCalls = mockSocket.on.mock.calls.filter(([event]) => event === "stream.online");
    const handler = onlineCalls[onlineCalls.length - 1]?.[1] as (data: unknown) => void;
    expect(handler).toBeDefined();

    act(() => {
      handler({ channelId: "c1", channelName: "demo", startedAt: "", notify: false });
    });
    expect(toast.success).not.toHaveBeenCalled();

    act(() => {
      handler({ channelId: "c1", channelName: "demo", startedAt: "", notify: true });
      handler({ channelId: "c1", channelName: "demo", startedAt: "" });
    });
    expect(toast.success).toHaveBeenCalledTimes(2);
  });
});
