// 第 6 輪審查 BX：Socket.IO handshake auth middleware 的錯誤處理。
// DB/快取錯誤原文不能回給客戶端，且必須留 server log。

jest.mock("../../db/prisma", () => ({
  prisma: { viewer: { findUnique: jest.fn() } },
}));

jest.mock("socket.io", () => ({
  Server: jest.fn(),
}));

jest.mock("@socket.io/redis-adapter", () => ({
  createAdapter: jest.fn(),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../../utils/jwt.utils", () => ({
  verifySocketToken: jest.fn(),
}));

jest.mock("../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
}));

import { Server } from "socket.io";

import { verifySocketToken } from "../../utils/jwt.utils";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";
import { logger } from "../../utils/logger";
import { WebSocketGateway } from "../websocket.gateway";

type AuthSocket = { handshake: { auth?: Record<string, unknown> }; data: Record<string, unknown> };
// XJ：io.use 現在是 void wrapper（authenticateSocket 內部 async），
// 完成訊號是 next 被呼叫，不是 middleware 回傳的 Promise。
type AuthMiddleware = (socket: AuthSocket, next: (err?: Error) => void) => void;

function runMiddleware(
  middleware: AuthMiddleware,
  socket: AuthSocket,
  next: jest.Mock
): Promise<void> {
  return new Promise((resolve) => {
    middleware(socket, (...args: [err?: Error]) => {
      next(...args);
      resolve();
    });
  });
}

function setupAuthMiddleware(): AuthMiddleware {
  const io = {
    use: jest.fn(),
    on: jest.fn(),
    to: jest.fn(),
    emit: jest.fn(),
    adapter: jest.fn(),
    sockets: { sockets: new Map(), adapter: { rooms: new Map() } },
    close: jest.fn().mockResolvedValue(undefined),
  };
  (Server as unknown as jest.Mock).mockReturnValue(io);

  const gateway = new WebSocketGateway();
  jest.spyOn(gateway as never, "setupRedisAdapter").mockResolvedValue(undefined as never);
  gateway.initialize({} as never);

  expect(io.use).toHaveBeenCalledTimes(1);
  return io.use.mock.calls[0][0] as AuthMiddleware;
}

describe("WebSocketGateway handshake auth (BX)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns a fixed message and logs when the snapshot lookup throws", async () => {
    const middleware = setupAuthMiddleware();
    (verifySocketToken as jest.Mock).mockReturnValue({ viewerId: "v1", tokenVersion: 1 });
    const dbErr = new Error('connect ECONNREFUSED 10.0.0.5:5432 (relation "viewers")');
    (getViewerAuthSnapshotById as jest.Mock).mockRejectedValue(dbErr);

    const next = jest.fn();
    await runMiddleware(middleware, { handshake: { auth: { token: "tok" } }, data: {} }, next);

    expect(next).toHaveBeenCalledTimes(1);
    const passed = next.mock.calls[0][0] as Error;
    expect(passed).toBeInstanceOf(Error);
    expect(passed.message).toBe("socket auth failed");
    expect(passed).not.toBe(dbErr);
    expect(logger.warn).toHaveBeenCalledWith("WebSocket", "Socket handshake auth failed", dbErr);
  });

  it("does not log for an invalid token and keeps its specific message", async () => {
    const middleware = setupAuthMiddleware();
    (verifySocketToken as jest.Mock).mockReturnValue(null);

    const next = jest.fn();
    await runMiddleware(middleware, { handshake: { auth: { token: "bad" } }, data: {} }, next);

    expect((next.mock.calls[0][0] as Error).message).toBe("invalid socket token");
    expect(logger.warn).not.toHaveBeenCalledWith(
      "WebSocket",
      "Socket handshake auth failed",
      expect.anything()
    );
  });

  // 第 6 輪審查 DJ N2：DB 故障期間每條連線都失敗，WARN 每分鐘只記一筆並帶抑制計數。
  it("throttles repeated handshake failure warnings with a suppressed count", async () => {
    jest.useFakeTimers();
    try {
      const middleware = setupAuthMiddleware();
      (verifySocketToken as jest.Mock).mockReturnValue({ viewerId: "v1", tokenVersion: 1 });
      (getViewerAuthSnapshotById as jest.Mock).mockRejectedValue(new Error("db down"));
      const socket = () => ({ handshake: { auth: { token: "tok" } }, data: {} });

      for (let i = 0; i < 5; i++) {
        const next = jest.fn();
        await runMiddleware(middleware, socket(), next);
        expect((next.mock.calls[0][0] as Error).message).toBe("socket auth failed");
      }
      const warnCalls = () =>
        (logger.warn as jest.Mock).mock.calls.filter(
          ([, msg]) => typeof msg === "string" && msg.startsWith("Socket handshake auth failed")
        );
      expect(warnCalls()).toHaveLength(1);

      jest.advanceTimersByTime(60_000);
      await runMiddleware(middleware, socket(), jest.fn());
      expect(warnCalls()).toHaveLength(2);
      expect(warnCalls()[1][1]).toBe(
        "Socket handshake auth failed (suppressed 4 similar warnings)"
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("passes through on a valid token", async () => {
    const middleware = setupAuthMiddleware();
    (verifySocketToken as jest.Mock).mockReturnValue({ viewerId: "v1", tokenVersion: 2 });
    (getViewerAuthSnapshotById as jest.Mock).mockResolvedValue({ tokenVersion: 2 });

    const next = jest.fn();
    const socket = { handshake: { auth: { token: "tok" } }, data: {} as Record<string, unknown> };
    await runMiddleware(middleware, socket, next);

    expect(next).toHaveBeenCalledWith();
    expect(socket.data.viewerId).toBe("v1");
  });
});
