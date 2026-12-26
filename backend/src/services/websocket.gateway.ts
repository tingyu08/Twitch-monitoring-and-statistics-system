import { Server as HttpServer, type IncomingMessage } from "http";
import { isIP } from "net";
import { Server, Socket } from "socket.io";
import { ipKeyGenerator } from "express-rate-limit";
import { createAdapter } from "@socket.io/redis-adapter";
import type Redis from "ioredis";
import { env } from "../config/env";
import { readEnv } from "../config/env-schema";
import { logger } from "../utils/logger";
import { createThrottledWarn } from "../utils/throttled-warn";
import { getRedisClient } from "../utils/redis-client";
import { isValidChannelId } from "../utils/channel-id";
import { verifySocketToken } from "../utils/jwt.utils";
import { getViewerAuthSnapshotById } from "../services/viewer-auth-snapshot.service";
import { createRateLimitStore } from "../utils/rate-limit-store";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import { prisma } from "../db/prisma";
import type {
  ChannelUpdatePayload,
  ChatHeatPayload,
  ClientToServerEvents,
  ServerToClientEvents,
  StatsUpdatePayload,
  StreamOfflinePayload,
  StreamOnlinePayload,
  StreamRaidPayload,
} from "../types/socket-events";

// ADS（rescore-2 #79）：gateway 套用 socket-events 契約型別。
// 發送端（job/EventSub）帶的 startedAt 是 Date | null，wire 契約是
// string | null；正規化集中在 gateway 出口，發送端不必各自轉換，
// Invalid Date 轉 null 不 throw（toISOString 會 throw 並被整批 catch
// 吞掉同批後續推播）。
type StreamOnlineInput = Omit<StreamOnlinePayload, "startedAt"> & {
  startedAt: Date | string | null;
};
type ChannelUpdateInput = Omit<ChannelUpdatePayload, "startedAt"> & {
  startedAt?: Date | string | null;
};

type StreamStatusBroadcast =
  | readonly ["stream.online", StreamOnlineInput]
  | readonly ["stream.offline", StreamOfflinePayload]
  | readonly ["channel.update", ChannelUpdateInput];

interface SocketData {
  viewerId?: string;
  tokenVersion?: number;
}

type GatewayServer = Server<ClientToServerEvents, ServerToClientEvents, never, SocketData>;
type GatewaySocket = Socket<ClientToServerEvents, ServerToClientEvents, never, SocketData>;

function normalizeStartedAt(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return typeof value === "string" ? value : null;
}

// 每條 socket 最多加入的 channel 房間數，防 room-flooding。
const MAX_CHANNEL_ROOMS_PER_SOCKET = 50;

// socket token 60 秒內可重複使用，handshake 不經 Express
// limiter；單一登入者反覆連線/斷線，每次都觸發不經快取的 DB tokenVersion
// 再驗證，可打滿連線池。每位 viewer 同時連線與每分鐘 handshake 都設上限，
// 兩項檢查都在查 DB 之前。
const MAX_SOCKETS_PER_VIEWER = 10;
const MAX_HANDSHAKES_PER_VIEWER_PER_MINUTE = 30;

// 第 6 輪審查 VR（SEC-7）：上面的上限都在 token 驗證後才生效，匿名
// 底層連線（engine.io handshake）沒有 IP 上限，可大量開連線耗資源。
// allowRequest 只在新 handshake（無 sid）觸發，以 IP 限流；額度刻意
// 寬鬆（同 NAT 多人多分頁 + 部署後重連風暴都不該被擋），只擋灌爆。
// connectTimeout 從預設 45 秒縮到 10 秒：正常 client 在 engine 連線後
// 立即送 namespace CONNECT，半開連線不需留那麼久。
const MAX_HANDSHAKES_PER_IP_PER_MINUTE = 120;
const SOCKET_CONNECT_TIMEOUT_MS = 10_000;

/**
 * 取 handshake 來源 IP。production 比照 app.ts 的 trust proxy 1：
 * 只信任最靠近的一層反向代理，取 X-Forwarded-For 最右一筆（代理
 * 記錄的客戶端）；非 production 不信任 XFF，避免本機直連偽造。
 * 格式不對就退回 socket remoteAddress。
 */
export function socketHandshakeIp(req: IncomingMessage): string {
  if (process.env.NODE_ENV === "production") {
    const forwarded = req.headers["x-forwarded-for"];
    const chain = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const clientIp = chain[chain.length - 1];
    if (clientIp && isIP(clientIp)) return clientIp;
  }
  return req.socket?.remoteAddress ?? "";
}

// join/leave-channel 的 channelId 可能是 DB uuid 或
// Twitch 數字 ID，只接受 1..64 字元的英數與 -_，擋超長字串佔記憶體與灌 log。
// 格式抽到 utils/channel-id.ts，與公開 streamer 路由共用。
// client 送上來的事件只有 join/leave-channel 這類小 payload，
// 單一封包上限從預設 1MB 降到 16KB。
const MAX_HTTP_BUFFER_SIZE = 16 * 1024;

function parseChannelId(payload: unknown): string | null {
  const channelId =
    typeof payload === "string"
      ? payload
      : (payload as { channelId?: unknown } | null | undefined)?.channelId;
  return isValidChannelId(channelId) ? channelId : null;
}

// Redis adapter client 的 error log 節流間隔。
const REDIS_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * 只在連線狀態轉換（up→down、down→up）時 log；斷線期間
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

/**
 * P1 Memory: Optimized WebSocket Gateway with room-based broadcasting
 * - Uses Socket.IO rooms to reduce O(n×m) traffic to O(n)
 * - Only sends updates to clients subscribed to specific channels
 */
export class WebSocketGateway {
  private io: GatewayServer | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private pendingChannelUpdates: Map<string, ChannelUpdatePayload> = new Map();
  private channelUpdateFlushTimer: NodeJS.Timeout | null = null;
  private readonly CHANNEL_UPDATE_DEBOUNCE_MS = readEnv("CHANNEL_UPDATE_DEBOUNCE_MS");
  private readonly MAX_PENDING_UPDATES = readEnv("MAX_PENDING_CHANNEL_UPDATES");
  // 改用 env 正規化 origin；原本直接讀 FRONTEND_URL，帶尾斜線時
  // socket.io polling 的 CORS 比對失敗。
  private readonly CORS_ORIGIN = env.frontendOrigin;
  // DB/快取故障時每條連線都會走到這兩個 catch，
  // 同類 WARN 節流成每分鐘一筆並帶抑制計數。
  private readonly warnHandshakeAuthFailed = createThrottledWarn(
    "WebSocket",
    "Socket handshake auth failed"
  );
  private readonly handshakeStore = createRateLimitStore("rl:ws:handshake:");
  // VR（SEC-7）：匿名 handshake 的 IP 限流，沿用既有限流 store
  // （Redis 就緒時跨實例計數，故障退回記憶體）。
  private readonly handshakeIpStore = createRateLimitStore("rl:ws:handshake-ip:");
  private readonly warnRevalidationFailed = createThrottledWarn(
    "WebSocket",
    "Socket token revalidation failed, disconnecting"
  );

  // 連線前先驗證 socket token。前端 socket 直接連後端、
  // HttpOnly cookie 到不了 handshake，所以用 POST /api/auth/socket-token
  // 簽發的 60 秒短效 token 做 auth（每次重連重新取）。匿名 handshake
  // 直接拒絕——SocketProvider 只在有 user 時才連線。
  // 驗證通過後把 viewerId 存在 socket.data，伺服器端直接加入 viewer 房間，
  // 不再接受 client 傳來的 viewerId。
  private registerAuthMiddleware(): void {
    if (!this.io) return;
    this.handshakeStore.init({ windowMs: 60_000 } as never);
    // XJ：io.use callback 型別為 void，async 直接傳入是 misused-promise；
    // 抽 authenticateSocket void 呼叫，內部 try/catch 全接、錯誤走 next。
    this.io.use((socket, next) => {
      void this.authenticateSocket(socket, next);
    });
  }

  private async authenticateSocket(
    socket: GatewaySocket,
    next: (err?: Error) => void
  ): Promise<void> {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== "string" || token.length === 0) {
        return next(new Error("missing socket token"));
      }
      const payload = verifySocketToken(token);
      if (!payload) {
        return next(new Error("invalid socket token"));
      }
      // 同時連線數上限（本實例 viewer 房間大小；多實例時為每實例上限）
      const connected = this.io?.sockets.adapter.rooms.get(`viewer:${payload.viewerId}`)?.size ?? 0;
      if (connected >= MAX_SOCKETS_PER_VIEWER) {
        return next(new Error("too many socket connections"));
      }
      // handshake 次數上限，擋連線/斷線循環打 DB（計數在查 DB 前）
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
      // DB/快取錯誤原文不回給客戶端，先記 log 再回固定訊息
      this.warnHandshakeAuthFailed(err);
      next(new Error("socket auth failed"));
    }
  }

  // VR（SEC-7）：engine.io allowRequest，token 驗證前的匿名連線先過
  // IP 限流。store 故障時放行（fail open）：限流是縱深防禦，不可讓
  // Redis/計數故障擋下正常連線，後面還有 token 與 viewer 上限把關。
  private allowHandshakeRequest = (
    req: IncomingMessage,
    callback: (err: string | null, success: boolean) => void
  ): void => {
    const key = ipKeyGenerator(socketHandshakeIp(req));
    Promise.resolve()
      .then(() => this.handshakeIpStore.increment(key))
      .then(({ totalHits }) => {
        if (totalHits > MAX_HANDSHAKES_PER_IP_PER_MINUTE) {
          callback("too many socket handshakes", false);
        } else {
          callback(null, true);
        }
      })
      .catch(() => callback(null, true));
  };

  public initialize(httpServer: HttpServer) {
    this.handshakeIpStore.init({ windowMs: 60_000 } as never);
    this.io = new Server<ClientToServerEvents, ServerToClientEvents, never, SocketData>(
      httpServer,
      {
        cors: {
          origin: this.CORS_ORIGIN,
          methods: ["GET", "POST"],
          credentials: true,
        },
        path: "/socket.io", // 默認路徑
        // 定期清理，避免連線狀態 Map 無界累積
        pingTimeout: 60000,
        pingInterval: 25000,
        maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE,
        // VR（SEC-7）：半開連線逾時縮短 + 匿名 handshake IP 限流
        connectTimeout: SOCKET_CONNECT_TIMEOUT_MS,
        allowRequest: this.allowHandshakeRequest,
      }
    );

    this.registerAuthMiddleware();

    this.io.on("connection", (socket) => {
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

      // 持久 error handler（避免 unhandled error 崩潰進程）與4 的重連狀態 log。
      // duplicate 繼承 base client 的 retryStrategy 會自己重連（subscriber 的
      // autoResubscribe 預設 true，重連後自動重新訂閱、廣播自行恢復）。
      // 斷線期間每次重試都會觸發 close/error，舊寫法每 2 秒 4 行 WARN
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
      // 失敗時關掉 duplicate client，否則它們會在背景無限重連並持續洩漏連線。
      for (const client of [pubClient, subClient]) {
        try {
          client?.disconnect();
        } catch (disconnectError) {
          logger.debug("WebSocket", "關閉 Redis duplicate client 失敗", disconnectError);
        }
      }
    }
  }

  private handleConnection(socket: GatewaySocket) {
    logger.debug("WebSocket", `Client connected: ${socket.id}`);

    // viewer 房間由伺服器端依驗證過的 token 加入，
    // 不再接受 client 傳來的 viewerId。
    const viewerId = socket.data.viewerId;
    if (viewerId) {
      // XJ：socket.io join/leave 回 Promise（redis adapter 同步加房間、
      // Promise 僅供 ack），失敗無處可回報，void 標明不等待。
      void socket.join(`viewer:${viewerId}`);
      // handshake 可能合併到登出前開始的 snapshot fill，
      // 在 disconnectViewerSockets 之後才 join。join 後以不經快取的 DB
      // tokenVersion 再驗一次；登出若在 revalidate 後才發生，socket 已在
      // room 內，會被 disconnectViewerSockets 抓到。DB 出錯 fail closed。
      const tokenVersion = socket.data.tokenVersion;
      // AAA：複查加 SHORT 逾時——舊版查詢卡住時 socket 一直留在
      // viewer 房間，註解說 fail closed 實際 fail open；逾時 throw
      // 走既有 catch 斷線。不用 LONG：前端連線穩定 15 秒重置退避，
      // 30 秒才踢會造成反覆快速重連。
      void withTimeout(
        prisma.viewer.findUnique({ where: { id: viewerId }, select: { tokenVersion: true } }),
        API_TIMEOUT_MS.SHORT,
        "socket tokenVersion revalidation timed out"
      )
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

    // 超過房間上限的 join 每條 socket 只 WARN 一次，其餘計數，
    // 斷線時若有被拒才以 debug 帶出總數；避免部署重連風暴時逐筆 WARN 洗版。
    let roomLimitRejected = 0;

    // P1 Memory: Join channel-specific rooms for targeted broadcasting
    // ADS：契約宣告 string，但 client 輸入不可信，維持 unknown + parseChannelId。
    socket.on("join-channel", (payload: unknown) => {
      const channelId = parseChannelId(payload);
      if (!channelId) {
        // 不合格直接忽略，log 不帶原始值。
        logger.debug(
          "WebSocket",
          `Client ${socket.id} sent invalid join-channel payload (ignored)`
        );
        return;
      }
      // 每條 socket 的 channel 房間數上限，防 room-flooding。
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
      void socket.join(`channel:${channelId}`);
    });

    // P1 Memory: Leave channel room when no longer needed
    socket.on("leave-channel", (payload: unknown) => {
      // 與 join-channel 同樣驗證格式。
      const channelId = parseChannelId(payload);
      if (channelId) {
        void socket.leave(`channel:${channelId}`);
      }
    });

    // P1 Memory: Join viewer-specific room for personal updates
    // no-op。viewer 房間已在連線時由伺服器端依驗證過的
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
  public emitViewerStats(viewerId: string, stats: StatsUpdatePayload) {
    if (!this.io) return;
    this.io.to(`viewer:${viewerId}`).emit("stats-update", stats);
  }

  /**
   * Send batched stats updates to a specific viewer
   */
  public emitViewerStatsBatch(viewerId: string, updates: StatsUpdatePayload[]) {
    if (!this.io || updates.length === 0) return;
    this.io.to(`viewer:${viewerId}`).emit("stats-update-batch", { updates });
  }

  /**
   * P1 Memory: Broadcast stream status updates ONLY to interested clients
   * Replaces global emit for stream.online/offline/update events
   */
  public broadcastStreamStatus(...[event, channelData]: StreamStatusBroadcast) {
    if (!this.io) return;

    if (event === "channel.update") {
      this.enqueueChannelUpdate({
        ...channelData,
        startedAt: normalizeStartedAt(channelData.startedAt),
      });
      return;
    }

    const payload: StreamOnlinePayload | StreamOfflinePayload =
      event === "stream.online"
        ? { ...channelData, startedAt: normalizeStartedAt(channelData.startedAt) }
        : channelData;

    // Client can join room by channelId or twitchChannelId
    // We emit to both rooms to be safe
    if (payload.channelId) {
      this.io.to(`channel:${payload.channelId}`).emit(event, payload);
    }
    if (payload.twitchChannelId) {
      this.io.to(`channel:${payload.twitchChannelId}`).emit(event, payload);
    }
  }

  private enqueueChannelUpdate(channelData: ChannelUpdatePayload): void {
    const key = channelData.channelId || channelData.twitchChannelId;
    if (!key) {
      // ADS：舊版無 ID 時走 generic emit 全域廣播給所有連線；
      // channel.update 是頻道狀態，沒有房間就沒有合法收件人，直接丟棄。
      logger.debug("WebSocket", "channel.update 無 channelId/twitchChannelId，丟棄不廣播");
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
  public broadcastChatHeat(data: ChatHeatPayload) {
    if (!this.io) return;

    // 明確白名單欄位，避免呼叫端夾帶聊天內容等多餘欄位被廣播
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
  public broadcastRaid(data: StreamRaidPayload) {
    if (!this.io) return;

    // Room-based broadcast - only clients subscribed to this channel will receive
    this.io.to(`channel:${data.channelId}`).emit("stream.raid", data);
  }

  // ADS（rescore-2 #79）：generic emit(event: string, data: unknown) 已刪除。
  // 它繞過契約、且允許把 viewer 專屬事件（如 stats-update）全域廣播；
  // 所有事件改走上方具名方法，型別由 socket-events 契約鎖定。

  public getConnectionCount(): number {
    if (!this.io) return 0;
    return this.io.sockets.sockets.size;
  }

  /**
   * 斷開某位 viewer 的所有 socket（登出時呼叫）。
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
