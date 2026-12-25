import { Server as HttpServer } from "http";
import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import type Redis from "ioredis";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { createThrottledWarn } from "../utils/throttled-warn";
import { getRedisClient } from "../utils/redis-client";
import { isValidChannelId } from "../utils/channel-id";
import { verifySocketToken } from "../modules/auth/jwt.utils";
import { getViewerAuthSnapshotById } from "../modules/viewer/viewer-auth-snapshot.service";
import { createRateLimitStore } from "../utils/rate-limit-store";
import { prisma } from "../db/prisma";

// 第 2 輪審查 H1：每條 socket 最多加入的 channel 房間數，防 room-flooding。
const MAX_CHANNEL_ROOMS_PER_SOCKET = 50;

// 第 6 輪審查 VH：socket token 60 秒內可重複使用，handshake 不經 Express
// limiter；單一登入者反覆連線/斷線，每次都觸發不經快取的 DB tokenVersion
// 再驗證，可打滿連線池。每位 viewer 同時連線與每分鐘 handshake 都設上限，
// 兩項檢查都在查 DB 之前。
const MAX_SOCKETS_PER_VIEWER = 10;
const MAX_HANDSHAKES_PER_VIEWER_PER_MINUTE = 30;

// 第 6 輪審查 CG N1：join/leave-channel 的 channelId 可能是 DB uuid 或
// Twitch 數字 ID，只接受 1..64 字元的英數與 -_，擋超長字串佔記憶體與灌 log。
// 第 6 輪審查 CH N2：格式抽到 utils/channel-id.ts，與公開 streamer 路由共用。
// 第 6 輪審查 CG N1：client 送上來的事件只有 join/leave-channel 這類小 payload，
// 單一封包上限從預設 1MB 降到 16KB。
const MAX_HTTP_BUFFER_SIZE = 16 * 1024;

function parseChannelId(payload: unknown): string | null {
  const channelId =
    typeof payload === "string"
      ? payload
      : (payload as { channelId?: unknown } | null | undefined)?.channelId;
  return isValidChannelId(channelId) ? channelId : null;
}

// 第 6 輪審查 CN：Redis adapter client 的 error log 節流間隔。
const REDIS_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * 第 6 輪審查 CN：只在連線狀態轉換（up→down、down→up）時 log；斷線期間
 * 每次重試的 close/error 不再逐筆 WARN，error 每個 client 最多每分鐘一行。
 */
export function attachRedisStateLogging(
  client: Pick<Redis, "on">,
  label: string,
  intervalMs = REDIS_ERROR_LOG_INTERVAL_MS
): void {
  let down = false;
  let lastErrorLogAt = 0;
  client.on("error", (err: unknown) => {
    const now = Date.now();
    if (now - lastErrorLogAt < intervalMs) return;
    lastErrorLogAt = now;
    logger.warn("WebSocket", `Redis ${label}錯誤`, err);
  });
  client.on("close", () => {
    if (down) return;
    down = true;
    logger.warn("WebSocket", `Redis ${label}連線中斷，等待自動重連`);
  });
  client.on("ready", () => {
    if (!down) return;
    down = false;
    lastErrorLogAt = 0;
    logger.info("WebSocket", `Redis ${label}已重新連線`);
  });
}

interface ViewerChannelStats {
  channelId: string;
  messageCount: number;
}

/**
 * P1 Memory: Optimized WebSocket Gateway with room-based broadcasting
 * - Uses Socket.IO rooms to reduce O(n×m) traffic to O(n)
 * - Only sends updates to clients subscribed to specific channels
 */
export class WebSocketGateway {
  private io: Server | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private pendingChannelUpdates: Map<
    string,
    { channelId?: string; twitchChannelId?: string; [key: string]: unknown }
  > = new Map();
  private channelUpdateFlushTimer: NodeJS.Timeout | null = null;
  private readonly CHANNEL_UPDATE_DEBOUNCE_MS = Number(
    process.env.CHANNEL_UPDATE_DEBOUNCE_MS || 800
  );
  private readonly MAX_PENDING_UPDATES = Number(process.env.MAX_PENDING_CHANNEL_UPDATES || 5000);
  // 第 6 輪審查 DI：改用 env 正規化 origin；原本直接讀 FRONTEND_URL，帶尾斜線時
  // socket.io polling 的 CORS 比對失敗。
  private readonly CORS_ORIGIN = env.frontendOrigin;
  // 第 6 輪審查 DJ N2：DB/快取故障時每條連線都會走到這兩個 catch，
  // 同類 WARN 節流成每分鐘一筆並帶抑制計數。
  private readonly warnHandshakeAuthFailed = createThrottledWarn(
    "WebSocket",
    "Socket handshake auth failed"
  );
  private readonly handshakeStore = createRateLimitStore("rl:ws:handshake:");
  private readonly warnRevalidationFailed = createThrottledWarn(
    "WebSocket",
    "Socket token revalidation failed, disconnecting"
  );

  // 第 2 輪審查 H1：連線前先驗證 socket token。前端 socket 直接連後端、
  // HttpOnly cookie 到不了 handshake，所以用 POST /api/auth/socket-token
  // 簽發的 60 秒短效 token 做 auth（每次重連重新取）。匿名 handshake
  // 直接拒絕——SocketProvider 只在有 user 時才連線。
  // 驗證通過後把 viewerId 存在 socket.data，伺服器端直接加入 viewer 房間，
  // 不再接受 client 傳來的 viewerId。
  private registerAuthMiddleware(): void {
    if (!this.io) return;
    this.handshakeStore.init?.({ windowMs: 60_000 } as never);
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token;
        if (typeof token !== "string" || token.length === 0) {
          return next(new Error("missing socket token"));
        }
        const payload = verifySocketToken(token);
        if (!payload) {
          return next(new Error("invalid socket token"));
        }
        // VH：同時連線數上限（本實例 viewer 房間大小；多實例時為每實例上限）
        const connected =
          this.io?.sockets.adapter.rooms.get(`viewer:${payload.viewerId}`)?.size ?? 0;
        if (connected >= MAX_SOCKETS_PER_VIEWER) {
          return next(new Error("too many socket connections"));
        }
        // VH：handshake 次數上限，擋連線/斷線循環打 DB（計數在查 DB 前）
        const { totalHits } = await this.handshakeStore.increment(payload.viewerId);
        if (totalHits > MAX_HANDSHAKES_PER_VIEWER_PER_MINUTE) {
          return next(new Error("too many socket handshakes"));
        }
        const viewer = await getViewerAuthSnapshotById(payload.viewerId);
        if (!viewer || payload.tokenVersion !== viewer.tokenVersion) {
          return next(new Error("socket token invalidated"));
        }
        socket.data.viewerId = payload.viewerId;
        socket.data.tokenVersion = payload.tokenVersion;
        next();
      } catch (err) {
        // 第 6 輪審查 BX：DB/快取錯誤原文不回給客戶端，先記 log 再回固定訊息
        this.warnHandshakeAuthFailed(err);
        next(new Error("socket auth failed"));
      }
    });
  }

  public initialize(httpServer: HttpServer) {
    this.io = new Server(httpServer, {
      cors: {
        origin: this.CORS_ORIGIN,
        methods: ["GET", "POST"],
        credentials: true,
      },
      path: "/socket.io", // 默認路徑
      // P1 Memory: Optimize for Zeabur free tier
      pingTimeout: 60000,
      pingInterval: 25000,
      maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE,
    });

    this.registerAuthMiddleware();

    this.io.on("connection", (socket: Socket) => {
      this.handleConnection(socket);
    });

    void this.setupRedisAdapter().catch((err) =>
      logger.warn("WebSocket", "初始化 Redis adapter 失敗", err)
    );

    logger.info("WebSocket", "Socket.IO Gateway 已初始化，支援 room 廣播");
  }

  private async setupRedisAdapter(): Promise<void> {
    if (!this.io) return;

    const { initRedis } = await import("../utils/redis-client");
    const connected = await initRedis();
    if (!connected) {
      logger.info("WebSocket", "Redis adapter 未啟用（Redis 無法使用）");
      return;
    }

    const baseClient = getRedisClient();
    if (!baseClient) return;

    let pubClient: Redis | null = null;
    let subClient: Redis | null = null;
    try {
      pubClient = baseClient.duplicate({ lazyConnect: true });
      subClient = baseClient.duplicate({ lazyConnect: true });

      // 持久 error handler（避免 unhandled error 崩潰進程）與第 3 輪審查 M4 的重連狀態 log。
      // duplicate 繼承 base client 的 retryStrategy 會自己重連（subscriber 的
      // autoResubscribe 預設 true，重連後自動重新訂閱、廣播自行恢復）。
      // 第 6 輪審查 CN：斷線期間每次重試都會觸發 close/error，舊寫法每 2 秒 4 行 WARN
      // 洗版。改為只在狀態轉換時 log，error 另行節流。
      attachRedisStateLogging(pubClient, "發送端");
      attachRedisStateLogging(subClient, "訂閱端");

      await Promise.all([pubClient.connect(), subClient.connect()]);

      this.pubClient = pubClient;
      this.subClient = subClient;
      this.io.adapter(createAdapter(this.pubClient, this.subClient));
      logger.info("WebSocket", "Redis adapter 已啟用，可進行跨實例廣播");
    } catch (error) {
      logger.warn("WebSocket", "啟用 Redis adapter 失敗，改用單機模式", error);
      // 第 6 輪審查 CN：失敗時關掉 duplicate client，否則它們會在背景無限重連並持續洩漏連線。
      for (const client of [pubClient, subClient]) {
        try {
          client?.disconnect();
        } catch (disconnectError) {
          logger.debug("WebSocket", "關閉 Redis duplicate client 失敗", disconnectError);
        }
      }
    }
  }

  private handleConnection(socket: Socket) {
    logger.debug("WebSocket", `Client connected: ${socket.id}`);

    // 第 2 輪審查 H1：viewer 房間由伺服器端依驗證過的 token 加入，
    // 不再接受 client 傳來的 viewerId。
    const viewerId = socket.data.viewerId as string | undefined;
    if (viewerId) {
      socket.join(`viewer:${viewerId}`);
      // 第 6 輪審查 AY：handshake 可能合併到登出前開始的 snapshot fill，
      // 在 disconnectViewerSockets 之後才 join。join 後以不經快取的 DB
      // tokenVersion 再驗一次；登出若在 revalidate 後才發生，socket 已在
      // room 內，會被 disconnectViewerSockets 抓到。DB 出錯 fail closed。
      const tokenVersion = socket.data.tokenVersion as number | undefined;
      void prisma.viewer
        .findUnique({ where: { id: viewerId }, select: { tokenVersion: true } })
        .then((viewer) => {
          if (!viewer || viewer.tokenVersion !== tokenVersion) {
            socket.disconnect(true);
          }
        })
        .catch((err) => {
          this.warnRevalidationFailed(err);
          socket.disconnect(true);
        });
    }

    // 第 6 輪審查 CQ：超過房間上限的 join 每條 socket 只 WARN 一次，其餘計數，
    // 斷線時若有被拒才以 debug 帶出總數；避免部署重連風暴時逐筆 WARN 洗版。
    let roomLimitRejected = 0;

    // P1 Memory: Join channel-specific rooms for targeted broadcasting
    socket.on("join-channel", (payload: unknown) => {
      const channelId = parseChannelId(payload);
      if (!channelId) {
        // 第 6 輪審查 CG N1：不合格直接忽略，log 不帶原始值。
        logger.debug(
          "WebSocket",
          `Client ${socket.id} sent invalid join-channel payload (ignored)`
        );
        return;
      }
      // 第 2 輪審查 H1：每條 socket 的 channel 房間數上限，防 room-flooding。
      const channelRooms = [...socket.rooms].filter((room) => room.startsWith("channel:"));
      if (
        !socket.rooms.has(`channel:${channelId}`) &&
        channelRooms.length >= MAX_CHANNEL_ROOMS_PER_SOCKET
      ) {
        roomLimitRejected += 1;
        if (roomLimitRejected === 1) {
          logger.warn(
            "WebSocket",
            `Client ${socket.id} reached channel room limit (${MAX_CHANNEL_ROOMS_PER_SOCKET}), ignoring join-channel: ${channelId} (further rejections on this socket are not logged)`
          );
        }
        return;
      }
      socket.join(`channel:${channelId}`);
    });

    // P1 Memory: Leave channel room when no longer needed
    socket.on("leave-channel", (payload: unknown) => {
      // 第 6 輪審查 CG N1：與 join-channel 同樣驗證格式。
      const channelId = parseChannelId(payload);
      if (channelId) {
        socket.leave(`channel:${channelId}`);
      }
    });

    // P1 Memory: Join viewer-specific room for personal updates
    // 第 2 輪審查 H1：no-op。viewer 房間已在連線時由伺服器端依驗證過的
    // token 加入；保留這個 handler 只是為了讓舊版前端 bundle 不會壞，
    // 傳來的 viewerId 一律忽略。
    socket.on("join-viewer", () => {
      logger.debug("WebSocket", `Client ${socket.id} sent deprecated join-viewer (ignored)`);
    });

    socket.on("disconnect", (reason) => {
      logger.debug("WebSocket", `Client disconnected: ${socket.id}, reason: ${reason}`);
      if (roomLimitRejected > 0) {
        logger.debug(
          "WebSocket",
          `Client ${socket.id} had ${roomLimitRejected} join-channel rejected by room limit`
        );
      }
    });

    // Send acknowledgment on connect
    socket.emit("connected", { socketId: socket.id });
  }

  /**
   * Send stats update to a specific viewer
   */
  public emitViewerStats(
    viewerId: string,
    stats: { channelId: string; messageCountDelta: number }
  ) {
    if (!this.io) return;
    this.io.to(`viewer:${viewerId}`).emit("stats-update", stats);
  }

  /**
   * Send batched stats updates to a specific viewer
   */
  public emitViewerStatsBatch(
    viewerId: string,
    updates: Array<{ channelId: string; messageCountDelta: number }>
  ) {
    if (!this.io || updates.length === 0) return;
    this.io.to(`viewer:${viewerId}`).emit("stats-update-batch", { updates });
  }

  /**
   * P1 Memory: Broadcast stream status updates ONLY to interested clients
   * Replaces global emit for stream.online/offline/update events
   */
  public broadcastStreamStatus(
    event: "stream.online" | "stream.offline" | "channel.update",
    channelData: { channelId?: string; twitchChannelId?: string; [key: string]: unknown }
  ) {
    if (!this.io) return;

    if (event === "channel.update") {
      this.enqueueChannelUpdate(channelData);
      return;
    }

    // Client can join room by channelId (DB ID) or twitchChannelId
    // We emit to both rooms to be safe
    if (channelData.channelId) {
      this.io.to(`channel:${channelData.channelId}`).emit(event, channelData);
    }
    if (channelData.twitchChannelId) {
      this.io.to(`channel:${channelData.twitchChannelId}`).emit(event, channelData);
    }
  }

  private enqueueChannelUpdate(channelData: {
    channelId?: string;
    twitchChannelId?: string;
    [key: string]: unknown;
  }): void {
    const key = channelData.channelId || channelData.twitchChannelId;
    if (!key) {
      this.emit("channel.update", channelData);
      return;
    }

    this.pendingChannelUpdates.set(key, channelData);

    if (this.pendingChannelUpdates.size > this.MAX_PENDING_UPDATES) {
      const overflow = this.pendingChannelUpdates.size - this.MAX_PENDING_UPDATES;
      for (let i = 0; i < overflow; i += 1) {
        const oldestKey = this.pendingChannelUpdates.keys().next().value;
        if (!oldestKey) {
          break;
        }
        this.pendingChannelUpdates.delete(oldestKey);
      }
    }

    if (this.channelUpdateFlushTimer) {
      return;
    }

    this.channelUpdateFlushTimer = setTimeout(() => {
      this.flushChannelUpdates();
    }, this.CHANNEL_UPDATE_DEBOUNCE_MS);
  }

  private flushChannelUpdates(): void {
    if (!this.io) {
      this.pendingChannelUpdates.clear();
      this.channelUpdateFlushTimer = null;
      return;
    }

    for (const channelData of this.pendingChannelUpdates.values()) {
      if (channelData.channelId) {
        this.io.to(`channel:${channelData.channelId}`).emit("channel.update", channelData);
      }
      if (channelData.twitchChannelId) {
        this.io.to(`channel:${channelData.twitchChannelId}`).emit("channel.update", channelData);
      }
    }

    this.pendingChannelUpdates.clear();
    this.channelUpdateFlushTimer = null;
  }

  /**
   * Broadcast Chat Heat alerts to channel subscribers (room-based)
   * P1 Optimization: Only send to clients subscribed to this channel
   */
  public broadcastChatHeat(data: { channelId: string; channelName: string; heatLevel: number }) {
    if (!this.io) return;

    // 第 6 輪審查 CX：明確白名單欄位，避免呼叫端夾帶聊天內容等多餘欄位被廣播
    const payload = {
      channelId: data.channelId,
      channelName: data.channelName,
      heatLevel: data.heatLevel,
    };

    // Room-based broadcast - only clients subscribed to this channel will receive
    this.io.to(`channel:${data.channelId}`).emit("chat.heat", payload);
  }

  /**
   * Broadcast Raid events to channel subscribers (room-based)
   * P1 Optimization: Only send to clients subscribed to this channel
   */
  public broadcastRaid(data: {
    channelId: string;
    channelName: string;
    raider: string;
    viewers: number;
  }) {
    if (!this.io) return;

    // Room-based broadcast - only clients subscribed to this channel will receive
    this.io.to(`channel:${data.channelId}`).emit("stream.raid", data);
  }

  /**
   * 通用廣播 (Restored to fix regression, but discouraged)
   * The ChatService depends on this for events like 'chat.heat' where it doesn't have the Channel ID handy.
   */
  public emit(event: string, data: unknown) {
    if (this.io) {
      this.io.emit(event, data);
    }
  }

  public getConnectionCount(): number {
    if (!this.io) return 0;
    return this.io.sockets.sockets.size;
  }

  /**
   * 第 2 輪審查 H1：斷開某位 viewer 的所有 socket（登出時呼叫）。
   * 只 bump tokenVersion 不夠——已開的 socket 還會繼續收到 viewer 房間的
   * 事件。經 Redis adapter 也有效。
   */
  public disconnectViewerSockets(viewerId: string): void {
    if (!this.io) return;
    this.io.in(`viewer:${viewerId}`).disconnectSockets();
  }

  public async shutdown(): Promise<void> {
    if (this.channelUpdateFlushTimer) {
      clearTimeout(this.channelUpdateFlushTimer);
      this.channelUpdateFlushTimer = null;
    }
    this.pendingChannelUpdates.clear();

    if (this.io) {
      await this.io.close();
      this.io = null;
    }

    try {
      await Promise.all([
        this.pubClient?.quit().catch((): undefined => undefined),
        this.subClient?.quit().catch((): undefined => undefined),
      ]);
    } finally {
      this.pubClient = null;
      this.subClient = null;
    }
  }
}

export const webSocketGateway = new WebSocketGateway();
