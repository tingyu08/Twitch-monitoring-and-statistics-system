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

// setupRedisAdapter 以 await import() 取 initRedis。jest 只在第一次 import
// 讀取匯出值並快取，之後的案例若用 spyOn 換上新函式，產品碼拿到的仍是舊的，
// 會停在「Redis 無法使用」而跑不到要驗的路徑。initRedis 必須整檔共用同一個
// mock，各案例只改回傳值（spyOn 遇到已是 mock 的函式會沿用、不替換）。
jest.mock("../../utils/redis-client", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/redis-client"),
  initRedis: jest.fn(),
  getRedisClient: jest.fn(),
}));
// npm test 帶 --experimental-vm-modules，動態 import 走 ESM loader；
// 明確註冊成同一份 mock，不依賴 loader 是否會查 jest.mock。
if (typeof jest.unstable_mockModule === "function") {
  jest.unstable_mockModule("../../utils/redis-client", () =>
    jest.requireMock("../../utils/redis-client")
  );
}

import { createAdapter } from "@socket.io/redis-adapter";
import { assignPrivate, fake, spyOnPrivate } from "../../../test-helpers/private-access";
import type { Server as HttpServer, IncomingMessage } from "http";

import type Redis from "ioredis";
import { Server, type Socket } from "socket.io";
import { env } from "../../config/env";
import * as redisClient from "../../utils/redis-client";
import { logger } from "../../utils/logger";
import { attachRedisStateLogging, socketHandshakeIp, WebSocketGateway } from "../websocket.gateway";

describe("WebSocketGateway initialize/setupRedisAdapter", () => {
  const createIo = () => ({
    // initialize() registers the socket auth middleware via io.use.
    use: jest.fn(),
    on: jest.fn(),
    to: jest.fn(),
    emit: jest.fn(),
    adapter: jest.fn(),
    sockets: { sockets: new Map() },
    close: jest.fn().mockResolvedValue(undefined),
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    // 上面兩個都不清 mock 的回傳設定，未用掉的 Once 會留到下一案例
    (redisClient.initRedis as jest.Mock).mockReset();
    (redisClient.getRedisClient as jest.Mock).mockReset();
  });

  it("initialize wires socket server, connection handler, and setup warning path", async () => {
    const io = createIo();
    (Server as unknown as jest.Mock).mockReturnValue(io);

    const gateway = new WebSocketGateway();
    const setupSpy = spyOnPrivate<WebSocketGateway["setupRedisAdapter"]>(
      gateway,
      "setupRedisAdapter"
    ).mockRejectedValueOnce(new Error("redis init failed"));
    const handleSpy = spyOnPrivate<WebSocketGateway["handleConnection"]>(
      gateway,
      "handleConnection"
    );

    gateway.initialize(fake<HttpServer>({}));

    expect(Server).toHaveBeenCalledTimes(1);
    expect(io.on).toHaveBeenCalledWith("connection", expect.any(Function));
    expect(setupSpy).toHaveBeenCalledTimes(1);

    const fakeSocket = fake<Socket>({
      id: "sock-1",
      data: {},
      on: jest.fn(),
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
    });
    const connectionHandler = io.on.mock.calls[0][1] as (socket: unknown) => void;
    connectionHandler(fakeSocket);
    expect(handleSpy).toHaveBeenCalledWith(fakeSocket);

    await Promise.resolve();

    expect(logger.warn).toHaveBeenCalledWith(
      "WebSocket",
      "初始化 Redis adapter 失敗",
      expect.any(Error)
    );
    expect(logger.info).toHaveBeenCalledWith(
      "WebSocket",
      "Socket.IO Gateway 已初始化，支援 room 廣播"
    );
  });

  // CORS origin 來自 env 正規化後的 frontendOrigin。
  it("initialize uses normalized env.frontendOrigin for socket.io CORS", () => {
    const io = createIo();
    (Server as unknown as jest.Mock).mockReturnValue(io);
    const original = env.frontendOrigin;
    env.frontendOrigin = "https://dashboard.example.com";
    try {
      const gateway = new WebSocketGateway();
      spyOnPrivate<WebSocketGateway["setupRedisAdapter"]>(
        gateway,
        "setupRedisAdapter"
      ).mockResolvedValueOnce(undefined);
      gateway.initialize(fake<HttpServer>({}));

      expect(Server).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          cors: expect.objectContaining({ origin: "https://dashboard.example.com" }),
        })
      );
    } finally {
      env.frontendOrigin = original;
    }
  });

  // connectTimeout 縮短 + allowRequest IP 限流，
  // 正常額度內不擋、超過才拒、不同 IP 互不影響。
  it("initialize sets connectTimeout and allowRequest IP rate limit (VR)", async () => {
    const io = createIo();
    (Server as unknown as jest.Mock).mockReturnValue(io);
    const gateway = new WebSocketGateway();
    spyOnPrivate<WebSocketGateway["setupRedisAdapter"]>(
      gateway,
      "setupRedisAdapter"
    ).mockResolvedValueOnce(undefined);
    gateway.initialize(fake<HttpServer>({}));

    const options = (Server as unknown as jest.Mock).mock.calls[0][1];
    expect(options.connectTimeout).toBe(10_000);
    expect(typeof options.allowRequest).toBe("function");

    const allow = (remoteAddress: string) =>
      new Promise<{ err: string | null; success: boolean }>((resolve) => {
        options.allowRequest(
          { headers: {}, socket: { remoteAddress } },
          (err: string | null, success: boolean) => resolve({ err, success })
        );
      });

    for (let i = 0; i < 120; i++) {
      await expect(allow("203.0.113.7")).resolves.toEqual({ err: null, success: true });
    }
    await expect(allow("203.0.113.7")).resolves.toEqual({
      err: "too many socket handshakes",
      success: false,
    });
    await expect(allow("203.0.113.8")).resolves.toEqual({ err: null, success: true });
  });

  it("allowRequest fails open when the rate limit store throws (VR)", async () => {
    const io = createIo();
    (Server as unknown as jest.Mock).mockReturnValue(io);
    const gateway = new WebSocketGateway();
    spyOnPrivate<WebSocketGateway["setupRedisAdapter"]>(
      gateway,
      "setupRedisAdapter"
    ).mockResolvedValueOnce(undefined);
    assignPrivate(gateway, "handshakeIpStore", {
      init: jest.fn(),
      increment: jest.fn().mockRejectedValue(new Error("store down")),
    });
    gateway.initialize(fake<HttpServer>({}));

    const options = (Server as unknown as jest.Mock).mock.calls[0][1];
    const result = await new Promise<{ err: string | null; success: boolean }>((resolve) => {
      options.allowRequest(
        { headers: {}, socket: { remoteAddress: "203.0.113.9" } },
        (err: string | null, success: boolean) => resolve({ err, success })
      );
    });
    expect(result).toEqual({ err: null, success: true });
  });

  it("socketHandshakeIp trusts only the nearest proxy hop in production (VR)", () => {
    const req = (headers: Record<string, string>, remoteAddress: string) =>
      fake<IncomingMessage>({ headers, socket: { remoteAddress } });
    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      // trust proxy 1：XFF 最右一筆是代理記錄的客戶端，左邊可偽造不取
      expect(
        socketHandshakeIp(req({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" }, "10.0.0.1"))
      ).toBe("203.0.113.7");
      expect(socketHandshakeIp(req({ "x-forwarded-for": "not-an-ip" }, "10.0.0.1"))).toBe(
        "10.0.0.1"
      );
      expect(socketHandshakeIp(req({}, "10.0.0.1"))).toBe("10.0.0.1");

      process.env.NODE_ENV = "development";
      expect(socketHandshakeIp(req({ "x-forwarded-for": "203.0.113.7" }, "127.0.0.1"))).toBe(
        "127.0.0.1"
      );
    } finally {
      process.env.NODE_ENV = original;
    }
  });

  it("setupRedisAdapter enables redis adapter when redis is available", async () => {
    const io = createIo();
    const gateway = new WebSocketGateway();
    gateway["io"] = fake(io);

    const pubClient = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn().mockResolvedValue(undefined),
    };
    const subClient = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn().mockResolvedValue(undefined),
    };
    const baseClient = {
      duplicate: jest
        .fn()
        .mockImplementationOnce(() => pubClient)
        .mockImplementationOnce(() => subClient),
    };

    jest.spyOn(redisClient, "initRedis").mockResolvedValueOnce(true);
    jest.spyOn(redisClient, "getRedisClient").mockReturnValueOnce(fake<Redis>(baseClient));
    (createAdapter as jest.Mock).mockReturnValueOnce("adapter-instance");

    await gateway["setupRedisAdapter"]();

    expect(redisClient.initRedis).toHaveBeenCalledTimes(1);
    expect(baseClient.duplicate).toHaveBeenCalledTimes(2);
    expect(pubClient.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(subClient.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(pubClient.connect).toHaveBeenCalledTimes(1);
    expect(subClient.connect).toHaveBeenCalledTimes(1);
    expect(createAdapter).toHaveBeenCalledWith(pubClient, subClient);
    expect(io.adapter).toHaveBeenCalledWith("adapter-instance");
    expect(gateway["pubClient"]).toBe(pubClient);
    expect(gateway["subClient"]).toBe(subClient);
  });

  it("setupRedisAdapter exits when redis is unavailable", async () => {
    const io = createIo();
    const gateway = new WebSocketGateway();
    gateway["io"] = fake(io);

    jest.spyOn(redisClient, "initRedis").mockResolvedValueOnce(false);
    const getRedisClientSpy = jest.spyOn(redisClient, "getRedisClient");

    await gateway["setupRedisAdapter"]();

    expect(redisClient.initRedis).toHaveBeenCalledTimes(1);
    expect(getRedisClientSpy).not.toHaveBeenCalled();
    expect(io.adapter).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("WebSocket", "Redis adapter 未啟用（Redis 無法使用）");
  });

  it("setupRedisAdapter handles duplicate/connect failures gracefully", async () => {
    const io = createIo();
    const gateway = new WebSocketGateway();
    gateway["io"] = fake(io);

    const pubClient = {
      on: jest.fn(),
      connect: jest.fn().mockRejectedValue(new Error("connect failed")),
      quit: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    const subClient = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn().mockResolvedValue(undefined),
      // disconnect 丟錯也不能讓 setup 炸掉
      disconnect: jest.fn(() => {
        throw new Error("already closed");
      }),
    };
    const baseClient = {
      duplicate: jest
        .fn()
        .mockImplementationOnce(() => pubClient)
        .mockImplementationOnce(() => subClient),
    };

    jest.spyOn(redisClient, "initRedis").mockResolvedValueOnce(true);
    jest.spyOn(redisClient, "getRedisClient").mockReturnValueOnce(fake<Redis>(baseClient));

    await gateway["setupRedisAdapter"]();

    expect(io.adapter).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "WebSocket",
      "啟用 Redis adapter 失敗，改用單機模式",
      expect.any(Error)
    );
    // 失敗時關掉 duplicate client，避免背景無限重連洩漏連線
    expect(pubClient.disconnect).toHaveBeenCalledTimes(1);
    expect(subClient.disconnect).toHaveBeenCalledTimes(1);
  });

  it("setupRedisAdapter returns early when io is missing", async () => {
    const gateway = new WebSocketGateway();
    gateway["io"] = null;
    const initRedisSpy = jest.spyOn(redisClient, "initRedis");

    await gateway["setupRedisAdapter"]();

    expect(initRedisSpy).not.toHaveBeenCalled();
  });

  it("setupRedisAdapter returns when base redis client is missing", async () => {
    const io = createIo();
    const gateway = new WebSocketGateway();
    gateway["io"] = fake(io);

    jest.spyOn(redisClient, "initRedis").mockResolvedValueOnce(true);
    jest.spyOn(redisClient, "getRedisClient").mockReturnValueOnce(null);

    await gateway["setupRedisAdapter"]();

    // 確認真的走到取 client 那步，而不是在 initRedis 就提早返回
    expect(redisClient.getRedisClient).toHaveBeenCalledTimes(1);
    expect(io.adapter).not.toHaveBeenCalled();
    expect(gateway["pubClient"]).toBeNull();
    expect(gateway["subClient"]).toBeNull();
  });

  it("setupRedisAdapter logs redis pub/sub error events", async () => {
    const io = createIo();
    const gateway = new WebSocketGateway();
    gateway["io"] = fake(io);

    let pubErrorHandler: ((err: Error) => void) | undefined;
    let subErrorHandler: ((err: Error) => void) | undefined;
    const pubClient = {
      on: jest.fn((event: string, cb: (err: Error) => void) => {
        if (event === "error") pubErrorHandler = cb;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn().mockResolvedValue(undefined),
    };
    const subClient = {
      on: jest.fn((event: string, cb: (err: Error) => void) => {
        if (event === "error") subErrorHandler = cb;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn().mockResolvedValue(undefined),
    };
    const baseClient = {
      duplicate: jest
        .fn()
        .mockImplementationOnce(() => pubClient)
        .mockImplementationOnce(() => subClient),
    };

    jest.spyOn(redisClient, "initRedis").mockResolvedValueOnce(true);
    jest.spyOn(redisClient, "getRedisClient").mockReturnValueOnce(fake<Redis>(baseClient));
    (createAdapter as jest.Mock).mockReturnValueOnce("adapter-instance");

    await gateway["setupRedisAdapter"]();

    const pubErr = new Error("pub-err");
    const subErr = new Error("sub-err");
    pubErrorHandler?.(pubErr);
    subErrorHandler?.(subErr);

    expect(logger.warn).toHaveBeenCalledWith("WebSocket", "Redis 發送端錯誤", pubErr);
    expect(logger.warn).toHaveBeenCalledWith("WebSocket", "Redis 訂閱端錯誤", subErr);
  });

  // 斷線期間 close/error 只在狀態轉換時 log，error 節流。
  it("attachRedisStateLogging logs only state transitions and throttles errors", () => {
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const client = {
      on: jest.fn((event: string, cb: (arg?: unknown) => void) => {
        handlers[event] = cb;
      }),
    };
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);

    attachRedisStateLogging(fake<Pick<Redis, "on">>(client), "發送端", 60_000);

    // 模擬斷線期間重試 3 輪（每輪 close + error）
    for (let i = 0; i < 3; i += 1) {
      nowSpy.mockReturnValue(1_000_000 + i * 2_000);
      handlers.close!();
      handlers.error!(new Error("ECONNREFUSED"));
    }
    const warnCalls = (logger.warn as jest.Mock).mock.calls;
    expect(warnCalls.filter((c) => c[1] === "Redis 發送端連線中斷，等待自動重連")).toHaveLength(1);
    expect(warnCalls.filter((c) => c[1] === "Redis 發送端錯誤")).toHaveLength(1);

    // 超過節流間隔才再 log 一次 error
    nowSpy.mockReturnValue(1_000_000 + 61_000);
    handlers.error!(new Error("ECONNREFUSED"));
    expect(
      (logger.warn as jest.Mock).mock.calls.filter((c) => c[1] === "Redis 發送端錯誤")
    ).toHaveLength(2);

    // 恢復時 info 一次；未斷線時的 ready 不 log
    handlers.ready!();
    handlers.ready!();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("WebSocket", "Redis 發送端已重新連線");

    // 再次斷線要重新 warn
    handlers.close!();
    expect(
      (logger.warn as jest.Mock).mock.calls.filter(
        (c) => c[1] === "Redis 發送端連線中斷，等待自動重連"
      )
    ).toHaveLength(2);
  });
});
