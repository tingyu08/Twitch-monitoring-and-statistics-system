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
});
