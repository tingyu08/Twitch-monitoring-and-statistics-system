import React from "react";
import { render } from "@testing-library/react";
import type { Socket } from "socket.io-client";

import { SocketContext, useSocket } from "../socket";

type UseSocketValue = ReturnType<typeof useSocket>;

const createMockSocket = (connected = true): Socket => {
  return {
    connected,
    emit: jest.fn(),
  } as unknown as Socket;
};

const HookConsumer = ({
  onRead,
}: {
  onRead: (value: UseSocketValue) => void;
}) => {
  const value = useSocket();
  onRead(value);
  return null;
};

describe("socket.ts", () => {
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  describe("useSocket", () => {
    it("returns default context value and keeps default handlers error-safe", () => {
      const onRead = jest.fn();

      render(React.createElement(HookConsumer, { onRead }));

      const value = onRead.mock.calls[0]?.[0] as UseSocketValue;
      expect(value.socket).toBeNull();
      expect(value.connected).toBe(false);
      expect(() => value.joinChannel("ch-1")).not.toThrow();
      expect(() => value.leaveChannel("ch-1")).not.toThrow();
    });

    it("returns provider value when wrapped by SocketContext.Provider", () => {
      const mockSocket = createMockSocket(true);
      const providedValue = {
        socket: mockSocket,
        connected: true,
        joinChannel: jest.fn(),
        leaveChannel: jest.fn(),
      };
      const onRead = jest.fn();

      render(
        React.createElement(
          SocketContext.Provider,
          { value: providedValue },
          React.createElement(HookConsumer, { onRead }),
        ),
      );

      expect(onRead).toHaveBeenCalledWith(providedValue);
    });
  });

});
