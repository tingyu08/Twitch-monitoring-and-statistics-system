jest.mock("../../db/prisma", () => ({
  prisma: { viewer: { findUnique: jest.fn().mockResolvedValue({ tokenVersion: 1 }) } },
}));

jest.mock("../../utils/jwt.utils", () => ({
  verifySocketToken: jest.fn(() => ({ viewerId: "v1", tokenVersion: 1 })),
}));

jest.mock("../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn().mockResolvedValue({ tokenVersion: 1 }),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { logger } from "../../utils/logger";
import { assignPrivate, fake, spyOnPrivate } from "../../../test-helpers/private-access";
import { WebSocketGateway } from "../websocket.gateway";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";

describe("WebSocketGateway", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("emits batch updates to viewer room", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to });

    gateway.emitViewerStatsBatch("viewer-1", [
      { channelId: "c1", messageCountDelta: 2 },
      { channelId: "c2", messageCountDelta: 1 },
    ]);

    expect(to).toHaveBeenCalledWith("viewer:viewer-1");
    expect(emit).toHaveBeenCalledWith("stats-update-batch", {
      updates: [
        { channelId: "c1", messageCountDelta: 2 },
        { channelId: "c2", messageCountDelta: 1 },
      ],
    });
  });

  it("does nothing for empty batch", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to });

    gateway.emitViewerStatsBatch("viewer-1", []);

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("broadcasts stream status to both room keys", () => {
    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });

    // startedAt 以 Date 傳入、出口正規化為 ISO 字串
    gateway.broadcastStreamStatus("stream.online", {
      channelId: "ch-1",
      channelName: "demo",
      twitchChannelId: "tw-1",
      title: "live",
      startedAt: new Date("2026-12-26T00:00:00.000Z"),
    });

    expect(events).toEqual([
      {
        room: "channel:ch-1",
        event: "stream.online",
        data: {
          channelId: "ch-1",
          channelName: "demo",
          twitchChannelId: "tw-1",
          title: "live",
          startedAt: "2026-12-26T00:00:00.000Z",
        },
      },
      {
        room: "channel:tw-1",
        event: "stream.online",
        data: {
          channelId: "ch-1",
          channelName: "demo",
          twitchChannelId: "tw-1",
          title: "live",
          startedAt: "2026-12-26T00:00:00.000Z",
        },
      },
    ]);
  });

  it("debounces channel.update and keeps latest payload per channel", () => {
    jest.useFakeTimers();

    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });
    assignPrivate(gateway, "CHANNEL_UPDATE_DEBOUNCE_MS", 10);

    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-1", title: "old" });
    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-1", title: "new" });

    expect(events).toHaveLength(0);

    jest.advanceTimersByTime(11);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      room: "channel:ch-1",
      event: "channel.update",
      data: { channelId: "ch-1", title: "new", startedAt: null },
    });
  });

  it("broadcasts chat heat and raid to channel room", () => {
    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });

    // 即使呼叫端夾帶 message 也不得被廣播
    gateway.broadcastChatHeat({
      channelId: "ch-1",
      channelName: "demo",
      heatLevel: 88,
      message: "wow",
    } as Parameters<typeof gateway.broadcastChatHeat>[0]);
    gateway.broadcastRaid({
      channelId: "ch-1",
      channelName: "demo",
      raider: "raider",
      viewers: 120,
    });

    expect(events).toEqual([
      {
        room: "channel:ch-1",
        event: "chat.heat",
        data: { channelId: "ch-1", channelName: "demo", heatLevel: 88 },
      },
      {
        room: "channel:ch-1",
        event: "stream.raid",
        data: { channelId: "ch-1", channelName: "demo", raider: "raider", viewers: 120 },
      },
    ]);
  });

  it("returns connection count and shuts down resources", async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    const pubQuit = jest.fn().mockResolvedValue(undefined);
    const subQuit = jest.fn().mockResolvedValue(undefined);
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({
      sockets: {
        sockets: new Map([
          ["a", {}],
          ["b", {}],
        ]),
      },
      close,
    });
    gateway["pubClient"] = fake({ quit: pubQuit });
    gateway["subClient"] = fake({ quit: subQuit });

    expect(gateway.getConnectionCount()).toBe(2);
    await gateway.shutdown();

    expect(close).toHaveBeenCalledTimes(1);
    expect(pubQuit).toHaveBeenCalledTimes(1);
    expect(subQuit).toHaveBeenCalledTimes(1);
    expect(gateway.getConnectionCount()).toBe(0);
  });

  it("supports direct emit helpers and channel stats broadcast", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to, emit });

    gateway.emitViewerStats("v-1", { channelId: "ch-2", messageCountDelta: 3 });

    expect(to).toHaveBeenCalledWith("viewer:v-1");
    expect(emit).toHaveBeenCalledWith("stats-update", { channelId: "ch-2", messageCountDelta: 3 });
    // generic emit 已刪除，不得再有全域廣播入口
    expect((gateway as unknown as { emit?: unknown }).emit).toBeUndefined();
  });

  it("drops channel.update payload without keys instead of global broadcast (ADS)", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to, emit });

    gateway.broadcastStreamStatus("channel.update", { title: "no-id-update" });

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("normalizes startedAt null and Invalid Date to null on stream.online (ADS)", () => {
    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });

    gateway.broadcastStreamStatus("stream.online", {
      channelId: "ch-1",
      channelName: "demo",
      startedAt: null,
    });
    gateway.broadcastStreamStatus("stream.online", {
      channelId: "ch-2",
      channelName: "demo2",
      startedAt: new Date(Number.NaN),
    });

    expect(events.map((e) => e.data.startedAt)).toEqual([null, null]);
  });

  it("emits single viewer stats update", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to });

    gateway.emitViewerStats("viewer-2", { channelId: "c9", messageCountDelta: 7 });

    expect(to).toHaveBeenCalledWith("viewer:viewer-2");
    expect(emit).toHaveBeenCalledWith("stats-update", {
      channelId: "c9",
      messageCountDelta: 7,
    });
  });

  it("drops oldest pending channel updates when queue exceeds max", () => {
    jest.useFakeTimers();

    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to });
    assignPrivate(gateway, "CHANNEL_UPDATE_DEBOUNCE_MS", 10);
    assignPrivate(gateway, "MAX_PENDING_UPDATES", 2);

    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-1", title: "first" });
    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-2", title: "second" });
    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-3", title: "third" });

    jest.advanceTimersByTime(11);

    const emittedChannelIds = events.map(
      (entry) => (entry.data as { channelId: string }).channelId
    );
    expect(emittedChannelIds).toEqual(["ch-2", "ch-3"]);
  });

  it("clears pending channel updates when flush runs without io", () => {
    jest.useFakeTimers();

    const gateway = new WebSocketGateway();

    gateway["pendingChannelUpdates"].set("ch-1", { channelId: "ch-1" });
    gateway["channelUpdateFlushTimer"] = setTimeout(() => undefined, 1000);
    gateway["io"] = null;

    gateway["flushChannelUpdates"]();

    expect(gateway["pendingChannelUpdates"].size).toBe(0);
    expect(gateway["channelUpdateFlushTimer"]).toBeNull();
  });

  it("handles join/leave/viewer events and emits connected ack", () => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const socket = {
      id: "sock-1",
      // Since e4efefb  the io.use auth middleware stores the verified viewerId in
      // socket.data and handleConnection reads it (websocket.gateway.ts).
      data: { viewerId: "v1", tokenVersion: 1 },
      // room-flood limit reads socket.rooms (websocket.gateway.ts).
      rooms: new Set<string>(),
      on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
      }),
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const gateway = new WebSocketGateway();

    gateway["handleConnection"](fake(socket));

    expect(socket.emit).toHaveBeenCalledWith("connected", { socketId: "sock-1" });

    handlers["join-channel"]!("c1");
    handlers["join-channel"]!({ channelId: "c2" });
    handlers["join-channel"]!({});

    handlers["leave-channel"]!("c1");
    handlers["leave-channel"]!({ channelId: "c2" });
    handlers["leave-channel"]!({});

    handlers["join-viewer"]!("v1");
    handlers["join-viewer"]!({ viewerId: "v2" });
    handlers["join-viewer"]!({});

    handlers.disconnect!("transport close");

    expect(socket.join).toHaveBeenCalledWith("channel:c1");
    expect(socket.join).toHaveBeenCalledWith("channel:c2");
    expect(socket.leave).toHaveBeenCalledWith("channel:c1");
    expect(socket.leave).toHaveBeenCalledWith("channel:c2");
    expect(socket.join).toHaveBeenCalledWith("viewer:v1");
    expect(socket.join).not.toHaveBeenCalledWith("viewer:v2");
    expect(logger.debug).toHaveBeenCalledWith("WebSocket", "Client connected: sock-1");
    expect(logger.debug).toHaveBeenCalledWith(
      "WebSocket",
      "Client disconnected: sock-1, reason: transport close"
    );
  });

  it("broadcastStreamStatus ignores stream events without identifiers", () => {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new WebSocketGateway();

    gateway["io"] = fake({ to });

    gateway.broadcastStreamStatus("stream.online", {
      channelId: "",
      channelName: "demo",
      title: "noop",
      startedAt: null,
    });

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("flushes channel.update to both channelId and twitchChannelId rooms", () => {
    jest.useFakeTimers();

    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });
    assignPrivate(gateway, "CHANNEL_UPDATE_DEBOUNCE_MS", 10);

    gateway.broadcastStreamStatus("channel.update", {
      channelId: "ch-main",
      twitchChannelId: "tw-main",
      title: "update",
    });

    jest.advanceTimersByTime(11);

    expect(events).toEqual([
      {
        room: "channel:ch-main",
        event: "channel.update",
        data: {
          channelId: "ch-main",
          twitchChannelId: "tw-main",
          title: "update",
          startedAt: null,
        },
      },
      {
        room: "channel:tw-main",
        event: "channel.update",
        data: {
          channelId: "ch-main",
          twitchChannelId: "tw-main",
          title: "update",
          startedAt: null,
        },
      },
    ]);
  });

  it("handles pending-queue overflow when oldest key is missing", async () => {
    jest.useFakeTimers();

    const gateway = new WebSocketGateway();
    gateway["io"] = fake({
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      close: jest.fn().mockResolvedValue(undefined),
    });
    assignPrivate(gateway, "MAX_PENDING_UPDATES", 2);

    const fakePending = {
      size: 3,
      set: jest.fn(),
      keys: jest.fn(() => ({ next: () => ({ value: undefined }) })),
      delete: jest.fn(),
      clear: jest.fn(),
      values: jest.fn(() => []),
    };
    gateway["pendingChannelUpdates"] = fake(fakePending);

    gateway.broadcastStreamStatus("channel.update", { channelId: "ch-x", title: "x" });

    expect(fakePending.set).toHaveBeenCalledWith("ch-x", {
      channelId: "ch-x",
      title: "x",
      startedAt: null,
    });
    expect(fakePending.delete).not.toHaveBeenCalled();

    await gateway.shutdown();
  });

  it("shutdown clears flush timer and tolerates redis quit failures", async () => {
    jest.useFakeTimers();

    const clearTimeoutSpy = jest.spyOn(global, "clearTimeout");
    const gateway = new WebSocketGateway();
    const timer = setTimeout(() => undefined, 1000);

    gateway["channelUpdateFlushTimer"] = timer;
    gateway["pendingChannelUpdates"].set("ch-1", { channelId: "ch-1" });
    gateway["io"] = null;
    gateway["pubClient"] = fake({ quit: jest.fn().mockRejectedValue(new Error("pub fail")) });
    gateway["subClient"] = fake({ quit: jest.fn().mockRejectedValue(new Error("sub fail")) });

    await expect(gateway.shutdown()).resolves.toBeUndefined();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    expect(gateway["channelUpdateFlushTimer"]).toBeNull();
    expect(gateway["pendingChannelUpdates"].size).toBe(0);
    expect(gateway["pubClient"]).toBeNull();
    expect(gateway["subClient"]).toBeNull();

    clearTimeoutSpy.mockRestore();
  });

  it("no-ops for guarded emit and broadcast methods when io is missing", () => {
    const gateway = new WebSocketGateway();
    gateway["io"] = null;

    expect(() =>
      gateway.emitViewerStats("viewer-x", { channelId: "ch-x", messageCountDelta: 1 })
    ).not.toThrow();
    expect(() =>
      gateway.broadcastStreamStatus("stream.offline", {
        channelId: "ch-x",
        channelName: "demo",
      })
    ).not.toThrow();
    expect(() =>
      gateway.broadcastChatHeat({ channelId: "ch-x", channelName: "demo", heatLevel: 1 })
    ).not.toThrow();
    expect(() =>
      gateway.broadcastRaid({ channelId: "ch-x", channelName: "demo", raider: "r", viewers: 1 })
    ).not.toThrow();
  });

  it("flushes channel.update to twitchChannelId room when channelId is absent", () => {
    jest.useFakeTimers();

    const events: Array<{
      room: string;
      event: string;
      data: { startedAt: unknown; channelId?: string };
    }> = [];
    const to = jest.fn().mockImplementation((room: string) => ({
      emit: (event: string, data: { startedAt: unknown; channelId?: string }) =>
        events.push({ room, event, data }),
    }));
    const gateway = new WebSocketGateway();
    gateway["io"] = fake({ to });
    assignPrivate(gateway, "CHANNEL_UPDATE_DEBOUNCE_MS", 10);

    gateway.broadcastStreamStatus("channel.update", {
      twitchChannelId: "tw-only",
      title: "update",
    });

    jest.advanceTimersByTime(11);

    expect(events).toEqual([
      {
        room: "channel:tw-only",
        event: "channel.update",
        data: { twitchChannelId: "tw-only", title: "update", startedAt: null },
      },
    ]);
  });
  it("disconnects socket when DB tokenVersion changed after handshake", async () => {
    const { prisma } = jest.requireMock("../../db/prisma");
    prisma.viewer.findUnique.mockResolvedValueOnce({ tokenVersion: 2 });
    const socket = {
      id: "sock-stale",
      data: { viewerId: "v1", tokenVersion: 1 },
      rooms: new Set<string>(),
      on: jest.fn(),
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const gateway = new WebSocketGateway();

    gateway["handleConnection"](fake(socket));
    // 複查包 withTimeout 後多一層 Promise.race microtask
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.join).toHaveBeenCalledWith("viewer:v1");
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  // 複查卡死 SHORT 逾時後斷線（舊版 socket 留在 viewer
  // 房間 fail open）
  it("disconnects socket when DB tokenVersion revalidation hangs past SHORT", async () => {
    jest.useFakeTimers();
    try {
      const { prisma } = jest.requireMock("../../db/prisma");
      prisma.viewer.findUnique.mockImplementationOnce(() => new Promise(() => undefined));
      const socket = {
        id: "sock-hang",
        data: { viewerId: "v1", tokenVersion: 1 },
        rooms: new Set<string>(),
        on: jest.fn(),
        join: jest.fn(),
        leave: jest.fn(),
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      const gateway = new WebSocketGateway();

      gateway["handleConnection"](fake(socket));
      expect(socket.disconnect).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(5_000);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });

  // channelId 只收 1..64 字元英數與 -_，不合格忽略且 log 不帶原始值。
  it("ignores invalid join/leave-channel payloads without logging the raw value", () => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const socket = {
      id: "sock-n1",
      data: {},
      rooms: new Set<string>(),
      on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
      }),
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const gateway = new WebSocketGateway();
    gateway["handleConnection"](fake(socket));
    (logger.debug as jest.Mock).mockClear();
    (logger.warn as jest.Mock).mockClear();

    const huge = "x".repeat(100_000);
    const invalid: unknown[] = [
      huge,
      { channelId: huge },
      "a".repeat(65),
      "has space",
      "chan:nested",
      "",
      123,
      null,
      undefined,
      { channelId: 42 },
      ["c1"],
    ];
    for (const payload of invalid) {
      handlers["join-channel"]!(payload);
      handlers["leave-channel"]!(payload);
    }

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.leave).not.toHaveBeenCalled();
    const logged = JSON.stringify([
      (logger.debug as jest.Mock).mock.calls,
      (logger.warn as jest.Mock).mock.calls,
    ]);
    expect(logged).not.toContain("xxxxxxxxxx");
    expect(logged).not.toContain("has space");

    // 合法值：DB uuid、Twitch 數字 ID、剛好 64 字元
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    handlers["join-channel"]!(uuid);
    handlers["join-channel"]!({ channelId: "141981764" });
    handlers["join-channel"]!("a".repeat(64));
    handlers["leave-channel"]!(uuid);
    expect(socket.join).toHaveBeenCalledWith(`channel:${uuid}`);
    expect(socket.join).toHaveBeenCalledWith("channel:141981764");
    expect(socket.join).toHaveBeenCalledWith(`channel:${"a".repeat(64)}`);
    expect(socket.leave).toHaveBeenCalledWith(`channel:${uuid}`);
  });

  // 超過房間上限的 join 每條 socket 只 WARN 一次，斷線時 debug 帶出總數。
  it("warns only once per socket when join-channel exceeds the room limit", () => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const rooms = new Set<string>();
    const socket = {
      id: "sock-cq",
      data: {},
      rooms,
      on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
      }),
      join: jest.fn((room: string) => rooms.add(room)),
      leave: jest.fn((room: string) => rooms.delete(room)),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const gateway = new WebSocketGateway();
    gateway["handleConnection"](fake(socket));
    (logger.warn as jest.Mock).mockClear();
    (logger.debug as jest.Mock).mockClear();

    for (let i = 0; i < 200; i += 1) {
      handlers["join-channel"]!(`c${i}`);
    }

    expect(socket.join).toHaveBeenCalledTimes(50);
    const limitWarns = (logger.warn as jest.Mock).mock.calls.filter(([, msg]) =>
      String(msg).includes("channel room limit")
    );
    expect(limitWarns).toHaveLength(1);

    // 已在房間內的頻道重送 join 不算被拒
    handlers["join-channel"]!("c0");
    // leave 騰出名額後可再加入
    handlers["leave-channel"]!("c0");
    handlers["join-channel"]!("c-new");
    expect(socket.join).toHaveBeenLastCalledWith("channel:c-new");

    handlers.disconnect!("transport close");
    expect(logger.debug).toHaveBeenCalledWith(
      "WebSocket",
      "Client sock-cq had 150 join-channel rejected by room limit"
    );
  });

  it("caps incoming socket packet size at 16KB", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const http = require("http") as typeof import("http");
    const gateway = new WebSocketGateway();
    spyOnPrivate<WebSocketGateway["setupRedisAdapter"]>(
      gateway,
      "setupRedisAdapter"
    ).mockResolvedValue(undefined);
    const server = http.createServer();

    gateway.initialize(server);

    expect(gateway["io"]!.engine.opts.maxHttpBufferSize).toBe(16 * 1024);
    await gateway.shutdown();
    server.close();
  });

  // handshake 同時連線與次數上限，檢查在查 DB 之前
  describe("handshake limits (VH)", () => {
    function setupGateway(rooms = new Map<string, Set<string>>()) {
      const gateway = new WebSocketGateway();
      let middleware: ((socket: unknown, next: (err?: Error) => void) => void) | null = null;
      gateway["io"] = fake({
        use: (fn: typeof middleware) => {
          middleware = fn;
        },
        sockets: { adapter: { rooms } },
      });
      gateway["registerAuthMiddleware"]();
      const run = async () => {
        const socket = { handshake: { auth: { token: "t" } }, data: {} as Record<string, unknown> };
        // io.use 現在是 void wrapper（authenticateSocket 內部 async），
        // 等 next 被呼叫才算完成，不能再 await middleware 本身。
        const error = await new Promise<Error | undefined>((resolve) => {
          middleware!(socket, (err?: Error) => resolve(err));
        });
        return { socket, error };
      };
      return { gateway, run };
    }

    it("rejects when viewer already has 10 sockets, without querying DB", async () => {
      (getViewerAuthSnapshotById as jest.Mock).mockClear();
      const rooms = new Map([
        ["viewer:v1", new Set(Array.from({ length: 10 }, (_, i) => `s${i}`))],
      ]);
      const { run } = setupGateway(rooms);
      const { error } = await run();
      expect(error?.message).toBe("too many socket connections");
      expect(getViewerAuthSnapshotById).not.toHaveBeenCalled();
    });

    it("rejects the 31st handshake within a minute, without querying DB", async () => {
      const { run } = setupGateway();
      for (let i = 0; i < 30; i += 1) {
        expect((await run()).error).toBeUndefined();
      }
      (getViewerAuthSnapshotById as jest.Mock).mockClear();
      const { error } = await run();
      expect(error?.message).toBe("too many socket handshakes");
      expect(getViewerAuthSnapshotById).not.toHaveBeenCalled();
    });
  });
});
