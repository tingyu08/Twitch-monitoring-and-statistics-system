/**
 * OpenAPI 成功回應覆蓋。
 *
 * 本檔以真 app（路由/middleware/controller/service 全真跑，mock 只到
 * prisma/cache/外部服務邊界）逐一打全部 87 操作：
 * - JSON 成功回應驗 openapi.yaml 同一份 schema，且斷言陣列非空、
 *   body 至少一處非 null 葉值（validator 對空陣列/null 不驗，
 *   不另外斷言就是假綠）。
 * - 非 JSON（302/307 轉址、204、CSV/PDF/zip、純文字）驗狀態碼與
 *   Location/Content-Type。
 * - 測試表即登記表：最後一支測試解析 yaml 全部操作，表內缺一即紅，
 *   新增操作不登記就過不了。豁免清單為空——mock DB 下「破壞性」
 *   不是理由，OAuth exchange/callback 以 auth.service 邊界 mock 打通。
 *
 * prisma mock 為 Proxy 通用 model：未登記的 model/method/SQL 一律
 * throw，不給預設值藏錯；fixture 列以 Prisma model 型別標註，
 * select 挑欄比照真 prisma（後端 select 改欄位時形狀跟著變）。
 */
import request from "supertest";
import * as fs from "fs";

jest.mock("../db/prisma", () => {
  const now = new Date("2026-03-30T00:00:00Z");
  const uuid = "00000000-0000-4000-8000-000000000001";
  // 通用 fixture 列：欄位型別對齊 schema（String/Int/Boolean/DateTime），
  // per-model 覆寫在 MODEL_OVERRIDES。relations 巢狀一層。
  const baseRow = (depth: number): Record<string, unknown> => ({
    id: uuid,
    streamerId: uuid,
    viewerId: uuid,
    channelId: uuid,
    userId: uuid,
    twitchUserId: "111",
    twitchChannelId: "222",
    channelName: "demo",
    displayName: "Demo",
    avatarUrl: "https://example.com/a.jpg",
    profileImageUrl: "https://example.com/a.jpg",
    title: "Live title",
    name: "demo-name",
    content: "template content",
    category: "Just Chatting",
    description: "desc",
    url: "https://twitch.tv/demo",
    thumbnailUrl: "https://example.com/t.jpg",
    embedUrl: "https://clips.twitch.tv/embed?clip=x",
    creatorName: "creator",
    creatorId: "333",
    twitchVideoId: "v1",
    twitchClipId: "c1",
    videoId: "v1",
    gameId: "g1",
    viewCount: 100,
    duration: 3600,
    durationSeconds: 3600,
    language: "zh",
    type: "archive",
    isLive: true,
    isMonitored: true,
    isAnonymous: false,
    isAnonymized: false,
    collectionPaused: false,
    consentedAt: now,
    consentVersion: 2,
    tokenVersion: 1,
    currentViewerCount: 42,
    currentTitle: "Live title",
    currentGameName: "Just Chatting",
    currentStreamStartedAt: now,
    lastLiveCheckAt: now,
    lastValidatedAt: now,
    lastWatchedAt: now,
    followedAt: now,
    startedAt: now,
    endedAt: null,
    createdAt: now,
    updatedAt: now,
    // 相對未來，避免寫死日期到期後下載 case 無故 410
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    snapshotDate: now,
    date: now,
    tier1Count: 90,
    tier2Count: 10,
    tier3Count: 0,
    totalSubscribers: 100,
    estimatedRevenue: 500,
    totalBits: 1000,
    eventCount: 10,
    bits: 100,
    watchSeconds: 3600,
    messageCount: 10,
    totalMessages: 10,
    chatMessages: 8,
    subscriptions: 1,
    cheers: 1,
    giftSubs: 0,
    raids: 0,
    emoteCount: 2,
    totalWatchTimeMinutes: 600,
    totalSessions: 5,
    avgViewers: 50,
    peakViewers: 80,
    viewerCount: 42,
    status: "active",
    source: "platform",
    role: "streamer",
    accessToken: "enc-access",
    refreshToken: "enc-refresh",
    scopes: "chat:read",
    failureCount: 0,
    ownerType: "streamer",
    layout: JSON.stringify([{ i: "card-1", x: 0, y: 0, w: 4, h: 4 }]),
    templateName: "t1",
    gameName: "Just Chatting",
    tags: JSON.stringify(["中文"]),
    publishedAt: now,
    totalChatMessages: 8,
    totalSubscriptions: 1,
    totalCheers: 1,
    trackingDays: 30,
    longestStreakDays: 7,
    currentStreakDays: 2,
    activeDaysLast30: 5,
    activeDaysLast90: 10,
    mostActiveMonth: "2026-03",
    mostActiveMonthCount: 5,
    avgSessionMinutes: 60,
    firstWatchedAt: now,
    watchTimePercentile: 90,
    messagePercentile: 80,
    lastHeartbeat: now,
    acquiredAt: now,
    instanceId: "instance-1",
    channelCount: 1,
    pauseCollection: false,
    isExternal: false,
    totalWatchMin: 600,
    lastWatched: now,
    streamStartedAt: now,
    metrics: [{ timestamp: now, viewerCount: 42 }],
    settings: {},
    collectChatMessages: true,
    collectWatchTime: true,
    collectSubscriptions: true,
    collectCheers: true,
    collectDailyWatchTime: true,
    collectWatchTimeDistribution: true,
    collectMonthlyAggregates: true,
    collectInteractions: true,
    collectInteractionFrequency: true,
    collectBadgeProgress: true,
    collectFootprintData: true,
    collectRankings: true,
    collectRadarAnalysis: true,
    downloadPath: "/tmp/aev-openapi-export.zip",
    fileSize: 1024,
    scheduledAt: now,
    executionScheduledAt: new Date("2027-03-30T00:00:00Z"),
    consentGivenAt: now,
    requestedAt: now,
    completedAt: now,
    reason: "test",
    errorMessage: null,
    dayOfWeek: 1,
    hour: 10,
    totalHours: 2,
    range: "30d",
    count: 1,
    ...(depth > 0
      ? {}
      : {
          streamer: baseRow(1),
          channel: baseRow(1),
          viewer: baseRow(1),
          user: baseRow(1),
          twitchTokens: [baseRow(1)],
        }),
  });

  const MODEL_OVERRIDES: Record<string, Record<string, unknown>> = {
    exportJob: { status: "completed" },
    video: { duration: "1h0m0s" },
    viewerChannelVideo: { duration: "1h0m0s" },
    deletionRequest: { status: "pending" },
    viewerPrivacyConsent: {
      consentVersion: "1",
      consentGivenAt: now,
      collectChatMessages: true,
      collectWatchTime: true,
      collectSubscriptions: true,
      collectCheers: true,
    },
  };

  const pickSelected = (
    row: Record<string, unknown>,
    args?: { select?: Record<string, unknown>; include?: Record<string, unknown> }
  ): Record<string, unknown> => {
    if (!args?.select) return row;
    const out: Record<string, unknown> = {};
    for (const [key, sel] of Object.entries(args.select)) {
      if (sel === true) out[key] = row[key];
      else if (sel && typeof sel === "object") {
        const nested = row[key] as Record<string, unknown> | Record<string, unknown>[] | undefined;
        const nestedSelect = sel as { select?: Record<string, unknown> };
        out[key] = Array.isArray(nested)
          ? nested.map((item) => pickSelected(item, nestedSelect))
          : nested
            ? pickSelected(nested, nestedSelect)
            : nested;
      }
    }
    return out;
  };

  const KNOWN_MODELS = new Set([
    "streamer",
    "viewer",
    "viewerMessageClearMarker",
    "refreshTokenFamily",
    "channel",
    "streamSession",
    "streamMetric",
    "viewerChannelDailyStat",
    "watchTimeRecalcQueue",
    "viewerChannelMessage",
    "extensionHeartbeatDedup",
    "viewerChannelMessageDailyAgg",
    "twitchToken",
    "systemSetting",
    "listenerInstance",
    "channelListenerLock",
    "userFollow",
    "viewerChannelLifetimeStats",
    "viewerChannelSummary",
    "channelHourlyStat",
    "viewerDashboardLayout",
    "viewerPrivacyConsent",
    "deletionRequest",
    "exportJob",
    "dataRetentionLog",
    "privacyAuditLog",
    "viewerChannelVideo",
    "viewerChannelClip",
    "video",
    "clip",
    "streamerSettingTemplate",
    "subscriptionSnapshot",
    "cheerEvent",
    "cheerDailyAgg",
  ]);

  // 整列回傳的 model 只給真欄位，否則通用 fixture 的額外欄位會被
  // schema 的未文件化欄位檢查誤報（真 prisma 列沒有那些欄位）。
  const MODEL_FIELDS: Record<string, string[]> = {
    viewerPrivacyConsent: [
      "id",
      "viewerId",
      "consentVersion",
      "consentGivenAt",
      "collectDailyWatchTime",
      "collectWatchTimeDistribution",
      "collectMonthlyAggregates",
      "collectChatMessages",
      "collectInteractions",
      "collectInteractionFrequency",
      "collectBadgeProgress",
      "collectFootprintData",
      "collectRankings",
      "collectRadarAnalysis",
      "updatedAt",
    ],
  };

  const modelMock = (model: string) =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          const row = () => {
            const full = { ...baseRow(0), ...(MODEL_OVERRIDES[model] ?? {}) };
            const fields = MODEL_FIELDS[model];
            if (!fields) return full;
            return Object.fromEntries(fields.map((f) => [f, full[f]]));
          };
          switch (prop) {
            case "findMany":
              return jest.fn(async (args?: never) => {
                const where = (args as { where?: { status?: string } } | undefined)?.where;
                // recover-invalid 只撈 invalid；fixture token 為 active，
                // 回空清單是真實形狀（total 0），不觸發真刷新。
                if (model === "twitchToken" && where?.status === "invalid") return [];
                return [pickSelected(row(), args)];
              });
            case "findFirst":
            case "findUnique":
            case "findUniqueOrThrow":
            case "create":
            case "update":
            case "upsert":
            case "delete":
              return jest.fn(async (args?: never) => pickSelected(row(), args));
            case "count":
              return jest.fn(async () => 1);
            case "aggregate":
              return jest.fn(async () => ({
                _sum: {
                  totalBits: 1000,
                  watchSeconds: 3600,
                  totalMessages: 10,
                  bits: 100,
                  chatMessages: 8,
                  subscriptions: 1,
                  cheers: 1,
                },
                _count: { _all: 1, status: 1 },
                _avg: { avgViewers: 50 },
                _max: { peakViewers: 80, date: now },
                _min: { startedAt: now, date: now },
              }));
            case "groupBy":
              return jest.fn(async () => [
                {
                  ...row(),
                  _count: { _all: 1, status: 1 },
                  _sum: { watchSeconds: 3600, totalMessages: 10, totalBits: 1000 },
                  _max: { date: now },
                  _min: { date: now },
                  _avg: { avgViewers: 50 },
                },
              ]);
            case "updateMany":
            case "deleteMany":
            case "createMany":
              return jest.fn(async () => ({ count: 1 }));
            default:
              throw new Error(`openapi-success-coverage: 未登記 prisma.${model}.${prop}`);
          }
        },
      }
    );

  const dispatchQueryRaw = (sql: string): unknown => {
    if (sql.trim() === "SELECT 1") return [{ "?column?": 1 }];
    if (sql.includes("FROM streamers")) return [{ id: uuid }];
    if (sql.includes("export_jobs")) return [{ id: uuid }];
    if (sql.includes("viewer_channel_summary") && sql.includes("merged_channels")) {
      return [
        {
          viewerId: uuid,
          channelId: uuid,
          twitchChannelId: "222",
          channelName: "demo",
          displayName: "Demo",
          avatarUrl: "https://example.com/a.jpg",
          category: "Just Chatting",
          isLive: true,
          viewerCount: 42,
          streamStartedAt: now,
          lastWatched: now,
          totalWatchMin: 600,
          messageCount: 10,
          isExternal: false,
          followedAt: now,
          updatedAt: now,
        },
      ];
    }
    if (sql.includes("FROM subscription_snapshots")) {
      return [
        {
          snapshotDate: now,
          tier1Count: 90,
          tier2Count: 10,
          tier3Count: 0,
          totalSubscribers: 100,
          estimatedRevenue: 500,
          subsTotal: 100,
          subsDelta: 5,
        },
      ];
    }
    if (sql.includes("MAX(date)")) return [{ latest: "2026-03-01" }];
    if (sql.includes("LEFT JOIN LATERAL")) {
      return [{ userName: "fan1", totalBits: BigInt(1000), eventCount: BigInt(3) }];
    }
    // 足跡頁每次讀取都會彙總，其 SQL 也含 COALESCE(SUM，必須先於收益
    // 分支比對；否則彙總解析失敗走退回路徑，成功路徑測不到
    if (sql.includes("active_dates")) {
      return [
        {
          channelId: uuid,
          trackingStartedAt: now,
          trackingDays: BigInt(5),
          activeDaysLast30: BigInt(5),
          activeDaysLast90: BigInt(5),
          mostActiveMonth: "2026-03",
          mostActiveMonthCount: BigInt(5),
          longestStreakDays: BigInt(3),
          currentStreakDays: BigInt(2),
        },
      ];
    }
    if (sql.includes("COALESCE(SUM")) return [{ totalBits: BigInt(8750), eventCount: BigInt(42) }];
    if (sql.includes("FROM cheer_daily_agg")) {
      return [{ date: "2026-03-01", totalBits: 5000, eventCount: 30, latest: "2026-03-01" }];
    }
    if (sql.includes("FROM cheer_events")) {
      return [
        { userName: "fan1", totalBits: BigInt(1000), eventCount: BigInt(3), date: "2026-03-01" },
      ];
    }
    if (sql.includes("channel_hourly_stats")) {
      return Array.from({ length: 168 }, (_, i) => ({
        dayOfWeek: Math.floor(i / 24),
        hour: i % 24,
        totalHours: 1,
        updatedAt: now,
      }));
    }
    if (sql.includes('COUNT(*)::integer AS "sessionCount"')) {
      return [{ bucketDate: now, totalSeconds: 3600, sessionCount: 1 }];
    }
    if (sql.includes("stream_sessions")) {
      return [
        {
          dayOfWeek: 1,
          hour: 10,
          totalHours: 2,
          maxUpdatedAt: now,
          totalSeconds: 3600,
          sessionCount: BigInt(1),
          bucketDate: now,
          gameName: "Just Chatting",
          weightedViewersSum: 180000,
          peakViewers: 80,
          streamCount: 1,
          id: uuid,
          startedAt: now,
          durationSeconds: 3600,
          avgViewers: 50,
          title: "Live",
          category: "Just Chatting",
        },
      ];
    }
    if (
      sql.includes("viewer_channel_daily_stats") ||
      sql.includes("viewer_channel_lifetime_stats")
    ) {
      return [
        {
          viewerId: uuid,
          channelId: uuid,
          date: now,
          watchSeconds: 3600,
          messageCount: 10,
          source: "extension",
          channelName: "demo",
          displayName: "Demo",
          avatarUrl: "https://example.com/a.jpg",
          isLive: true,
          hasActiveSession: true,
          currentViewerCount: 42,
          currentStreamStartedAt: now,
          currentGameName: "Just Chatting",
          totalWatchTimeMinutes: 600,
          totalMessages: 10,
          lastWatchedAt: now,
          followedAt: now,
          dailyWatchMin: 60,
          trackingStartedAt: now,
          trackingDays: BigInt(5),
          activeDaysLast30: BigInt(5),
          activeDaysLast90: BigInt(5),
          mostActiveMonth: "2026-03",
          mostActiveMonthCount: BigInt(5),
          longestStreakDays: BigInt(3),
          currentStreakDays: BigInt(2),
          count: BigInt(1),
        },
      ];
    }
    if (sql.includes("current_setting")) return [{ timezone: "UTC" }];
    if (sql.includes("pg_try_advisory")) return [{ locked: true }];
    if (sql.includes("EXISTS")) return [{ remaining: false, mismatch: false }];
    if (sql.includes("FROM viewers"))
      return [{ id: uuid, isAnonymized: false, collectionPaused: false }];
    if (sql.includes("DELETE FROM"))
      return [{ accessToken: "enc", refreshToken: "enc", id: uuid, downloadPath: "/tmp/x.zip" }];
    if (sql.includes("refresh_token_families")) {
      return [
        {
          generation: 1,
          viewerId: uuid,
          rotatedAt: now,
          expiresAt: now,
          createdAt: now,
          dbNow: now,
          tokenVersion: 1,
          isAnonymized: false,
          twitchUserId: "111",
        },
      ];
    }
    if (sql.includes("extension_heartbeat_dedups")) return [];
    if (sql.includes("viewer_message_clear_markers")) return [];
    throw new Error(`openapi-success-coverage: 未登記 $queryRaw SQL: ${sql.slice(0, 160)}`);
  };

  const prismaMock: Record<string, unknown> = new Proxy(
    {
      $queryRaw: jest.fn((...args: unknown[]) => {
        const first = args[0] as { strings?: string[] } | TemplateStringsArray;
        const sql = Array.isArray(first)
          ? first.join("?")
          : ((first as { strings?: string[] }).strings?.join("?") ?? String(first));
        return Promise.resolve(dispatchQueryRaw(sql));
      }),
      $executeRaw: jest.fn(async () => 1),
      $transaction: jest.fn(async (arg: unknown) => {
        if (typeof arg === "function") {
          return (arg as (mockTx: unknown) => unknown)(prismaMock);
        }
        return Promise.all(arg as Promise<unknown>[]);
      }),
      $connect: jest.fn(async () => undefined),
      $disconnect: jest.fn(async () => undefined),
    } as Record<string, unknown>,
    {
      get(target, prop): unknown {
        if (typeof prop !== "string") return undefined;
        if (prop in target) return target[prop];
        if (!KNOWN_MODELS.has(prop)) {
          throw new Error(`openapi-success-coverage: 未登記 prisma model ${prop}`);
        }
        return modelMock(prop);
      },
    }
  );
  return { prisma: prismaMock };
});

jest.mock("../utils/cache-manager", () => {
  const passthrough = (_key: string, factory: () => Promise<unknown>) => factory();
  return {
    cacheManager: {
      getOrSetWithTags: jest.fn(passthrough),
      getOrSet: jest.fn(passthrough),
      get: jest.fn().mockReturnValue(undefined),
      set: jest.fn(),
      setWithTags: jest.fn(),
      delete: jest.fn(async () => undefined),
      deleteRevenueCache: jest.fn(async () => undefined),
      invalidateTag: jest.fn(async () => undefined),
      getStats: jest.fn().mockReturnValue({
        hits: 1,
        misses: 1,
        size: 1,
        itemCount: 1,
        memoryUsage: 1024,
        hitRate: 50,
      }),
      resetStats: jest.fn(),
    },
    CacheKeys: new Proxy(
      {},
      {
        get:
          (_t, prop) =>
          (...args: unknown[]) =>
            `${String(prop)}:${args.join(":")}`,
      }
    ),
    CacheTTL: { SHORT: 30, MEDIUM: 180, LONG: 600, VERY_LONG: 1800 },
    getAdaptiveTTL: jest.fn().mockReturnValue(60),
  };
});

jest.mock("../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(async () => ({
    ApiClient: class {
      videos = { getVideosByUser: jest.fn(async () => ({ data: [] })) };
      clips = { getClipsForBroadcaster: jest.fn(async () => ({ data: [] })) };
      search = {
        searchCategories: jest.fn(async () => ({
          data: [{ id: "g1", name: "Just Chatting", boxArtUrl: "https://example.com/g.jpg" }],
        })),
      };
      subscriptions = {
        getSubscriptions: jest.fn(async () => ({ data: [], total: 0, points: 0 })),
        getSubscriptionsPaginated: jest.fn(),
      };
      callApi = jest.fn(async () => ({ data: [] }));
    },
  })),
  importTwurpleAuth: jest.fn(async () => ({
    AppTokenAuthProvider: class {
      getAppAccessToken = jest.fn(async () => ({
        accessToken: "app-token",
        expiresIn: 3600,
        obtainmentTimestamp: Date.now(),
      }));
    },
    RefreshingAuthProvider: class {
      onRefresh = jest.fn();
      onRefreshFailure = jest.fn();
      addUserForToken = jest.fn(async () => "111");
    },
    StaticAuthProvider: class {},
  })),
  importTwurpleChat: jest.fn(),
  importTwurpleEventSub: jest.fn(),
  importPLimit: jest.fn(async () => ({ default: () => (fn: () => unknown) => fn() })),
}));

jest.mock("../utils/crypto.utils", () => ({
  decryptToken: jest.fn((v: string) => `dec:${v}`),
  encryptToken: jest.fn((v: string) => `enc:${v}`),
}));

jest.mock("../services/viewer-auth-snapshot.service", () => ({
  invalidateViewerAuthSnapshot: jest.fn(),
  refreshViewerAuthSnapshot: jest.fn(async () => undefined),
  getViewerTokenVersion: jest.fn(async () => 1),
  getViewerAuthSnapshotByTwitchUserId: jest.fn(async () => ({
    id: "00000000-0000-4000-8000-000000000001",
    viewerId: "00000000-0000-4000-8000-000000000001",
    twitchUserId: "111",
    tokenVersion: 1,
    collectionPaused: false,
    consentedAt: new Date("2026-03-01T00:00:00Z"),
    consentVersion: 2,
  })),
  getViewerAuthSnapshotById: jest.fn(async () => ({
    id: "00000000-0000-4000-8000-000000000001",
    viewerId: "00000000-0000-4000-8000-000000000001",
    twitchUserId: "111",
    tokenVersion: 1,
    collectionPaused: false,
    consentedAt: new Date("2026-03-01T00:00:00Z"),
    consentVersion: 2,
  })),
}));

jest.mock("../modules/auth/auth.service", () => ({
  handleStreamerTwitchCallback: jest.fn(async () => ({
    accessToken: "access-token",
    refreshToken: "refresh-token",
  })),
  LoginAccountStateError: class LoginAccountStateError extends Error {},
}));

jest.mock("../services/refresh-token-family.service", () => ({
  rotateRefreshTokenFamily: jest.fn(async () => ({ kind: "rotated", gen: 2 })),
  createRefreshTokenFamily: jest.fn(async () => "fid-1"),
  deleteRefreshTokenFamiliesForViewer: jest.fn(async () => undefined),
  deleteRefreshTokenFamilies: jest.fn(async () => undefined),
}));

jest.mock("../services/websocket.gateway", () => ({
  webSocketGateway: {
    broadcastChatHeat: jest.fn(),
    broadcastRaid: jest.fn(),
    disconnectViewerSockets: jest.fn(),
    getStats: jest.fn().mockReturnValue({ connectedClients: 0, channels: 0 }),
  },
}));

jest.mock("axios", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => ({
      status: 200,
      data: { expires_in: 3600, login: "demo", user_id: "111", scopes: [] },
    })),
    post: jest.fn(async () => ({
      status: 200,
      data: { access_token: "access", refresh_token: "refresh", expires_in: 3600 },
    })),
    isAxiosError: jest.fn(() => false),
  },
}));

jest.mock("../services/chat-listener-manager", () => ({
  chatListenerManager: {
    getChannels: jest.fn(() => [
      {
        channelName: "demo",
        isLive: true,
        priority: 10,
        lastActivity: new Date("2026-03-30T00:00:00Z"),
      },
    ]),
    requestListen: jest.fn(async () => true),
    stopListening: jest.fn(async () => undefined),
    getStats: jest.fn(() => ({
      totalChannels: 1,
      activeChannels: 1,
      pausedChannels: 0,
      lastHealthCheck: new Date("2026-03-30T00:00:00Z"),
      isHealthy: true,
      instanceId: "standalone",
    })),
    getHealthStatus: jest.fn(() => ({
      status: "healthy",
      details: {
        connected: true,
        channelCount: 1,
        maxChannels: 100,
        lastHealthCheck: "2026-03-30T00:00:00.000Z",
      },
    })),
  },
}));

jest.mock("../modules/extension/heartbeat-ingest.service", () => ({
  ingestHeartbeat: jest.fn(async () => ({ kind: "accepted" })),
}));

import {
  expectResponseMatchesSchema,
  loadOpenApi,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";
import { signAccessToken, signExtensionToken, signRefreshToken } from "../utils/jwt.utils";

process.env.ENABLE_MONITORING = "true";
process.env.EVENTSUB_ENABLED = "true";
process.env.EVENTSUB_CALLBACK_URL = "https://example.com/api/eventsub";
process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
process.env.TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || "test-client-id";
process.env.TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || "test-client-secret";
// admin 白名單：每案例不同 twitchUserId 避開 apiLimiter 共用額度
process.env.ADMIN_TWITCH_USER_IDS = Array.from({ length: 300 }, (_, i) => `admin-${i}`).join(",");
// Twitch Helix 邊界：頻道設定與遊戲搜尋走全域 fetch，mock 回真形狀。
global.fetch = jest.fn(async (input: unknown) => {
  const url = String(input);
  const data = url.includes("search/categories")
    ? [{ id: "g1", name: "Just Chatting", box_art_url: "https://example.com/{width}x{height}.jpg" }]
    : [
        {
          title: "Live title",
          game_id: "g1",
          game_name: "Just Chatting",
          tags: ["中文"],
          broadcaster_language: "zh",
        },
      ];
  return {
    ok: true,
    status: 200,
    json: async () => ({
      data,
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 3600,
      scope: [],
    }),
  };
}) as unknown as typeof fetch;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;

const doc = loadOpenApi();
const UUID = "00000000-0000-4000-8000-000000000001";
let seq = 0;

function authCookie(admin = false): string {
  seq += 1;
  const token = signAccessToken({
    streamerId: UUID,
    viewerId: UUID,
    twitchUserId: admin ? `admin-${seq}` : `user-${seq}`,
    displayName: "Demo",
    role: "streamer",
    tokenVersion: 1,
  });
  return `auth_token=${token}`;
}

type CaseKind = "json" | "redirect" | "empty" | "text" | "download";
interface SuccessCase {
  method: "get" | "post" | "put" | "patch" | "delete";
  url: string;
  path: string;
  status: number;
  kind: CaseKind;
  auth?: "streamer" | "admin" | "extension" | "none";
  body?: Record<string, unknown>;
  cookies?: string;
  headers?: Record<string, string>;
  /** 允許空陣列的路徑尾綴（逐條列，validator 不驗空陣列 items） */
  allowEmptyPaths?: string[];
  /** 頂層選填欄位（變異自測跳過，schema 本就非 required） */
  optionalTopLevel?: string[];
  /** nullable 欄位全 null 允許（逐條列理由） */
  allowAllNull?: string;
}

const S = "streamer" as const;
const A = "admin" as const;
const CASES: SuccessCase[] = [
  // auth
  {
    method: "get",
    url: "/auth/twitch/login",
    path: "/auth/twitch/login",
    status: 302,
    kind: "redirect",
    auth: "none",
  },
  {
    method: "get",
    url: "/auth/twitch/callback?code=x&state=y",
    path: "/auth/twitch/callback",
    status: 302,
    kind: "redirect",
    auth: "none",
    cookies: "twitch_auth_state=y",
  },
  {
    method: "get",
    url: "/api/auth/me",
    path: "/api/auth/me",
    status: 200,
    kind: "json",
    auth: S,
    optionalTopLevel: ["streamerId", "viewerId", "avatarUrl", "channelUrl"],
  },
  {
    method: "post",
    url: "/api/auth/logout",
    path: "/api/auth/logout",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/auth/twitch/exchange",
    path: "/auth/twitch/exchange",
    status: 200,
    kind: "json",
    auth: "none",
    body: { code: "code-1", state: "y" },
    cookies: "twitch_auth_state=y",
  },
  {
    method: "post",
    url: "/api/auth/socket-token",
    path: "/api/auth/socket-token",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/api/auth/refresh",
    path: "/api/auth/refresh",
    status: 200,
    kind: "json",
    auth: "none",
    cookies: "refresh",
  },
  // viewer
  {
    method: "post",
    url: "/api/viewer/consent",
    path: "/api/viewer/consent",
    status: 200,
    kind: "json",
    auth: S,
    body: { consented: true, consentVersion: 2 },
  },
  {
    method: "get",
    url: "/api/viewer/channels",
    path: "/api/viewer/channels",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: `/api/viewer/stats/${UUID}`,
    path: "/api/viewer/stats/{channelId}",
    status: 200,
    kind: "json",
    auth: S,
    // 全開時 hiddenSections 為空陣列（items 由遮罩單元測試覆蓋）
    allowEmptyPaths: [".hiddenSections"],
  },
  {
    method: "get",
    url: `/api/viewer/channel-detail/${UUID}`,
    path: "/api/viewer/channel-detail/{channelId}",
    status: 200,
    kind: "json",
    auth: S,
    // partialFailures 為 optional：舊快取缺欄位不違反合約
    optionalTopLevel: ["partialFailures"],
    allowEmptyPaths: [".partialFailures", ".hiddenSections"],
  },
  {
    method: "get",
    url: `/api/viewer/${UUID}/channels/${UUID}/message-stats`,
    path: "/api/viewer/{viewerId}/channels/{channelId}/message-stats",
    status: 200,
    kind: "json",
    auth: S,
    // 全開時 hiddenSections 為空陣列（items 由遮罩單元測試覆蓋）
    allowEmptyPaths: [".hiddenSections"],
  },
  {
    method: "get",
    url: `/api/viewer/${UUID}/channels/${UUID}/lifetime-stats`,
    path: "/api/viewer/{viewerId}/channels/{channelId}/lifetime-stats",
    status: 200,
    kind: "json",
    auth: S,
    // 全開時 hiddenSections 為空陣列（items 由遮罩單元測試覆蓋）
    allowEmptyPaths: [".hiddenSections"],
  },
  {
    method: "post",
    url: "/api/viewer/listen-channels",
    path: "/api/viewer/listen-channels",
    status: 200,
    kind: "json",
    auth: S,
    body: { channels: [{ channelName: "demo", isLive: true }] },
  },
  {
    method: "post",
    url: "/api/viewer/dashboard-layout",
    path: "/api/viewer/dashboard-layout",
    status: 200,
    kind: "json",
    auth: S,
    body: { channelId: UUID, layout: [{ i: "card-1", x: 0, y: 0, w: 4, h: 4 }] },
  },
  {
    method: "get",
    url: `/api/viewer/dashboard-layout/${UUID}`,
    path: "/api/viewer/dashboard-layout/{channelId}",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "delete",
    url: `/api/viewer/dashboard-layout/${UUID}`,
    path: "/api/viewer/dashboard-layout/{channelId}",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/viewer/pref/status",
    path: "/api/viewer/pref/status",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "patch",
    url: "/api/viewer/pref/status",
    path: "/api/viewer/pref/status",
    status: 200,
    kind: "json",
    auth: S,
    body: { collectChatMessages: true },
  },
  {
    method: "post",
    url: "/api/viewer/pref/opt-all",
    path: "/api/viewer/pref/opt-all",
    status: 200,
    kind: "json",
    auth: S,
    body: {},
  },
  {
    method: "get",
    url: "/api/viewer/privacy/settings",
    path: "/api/viewer/privacy/settings",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "put",
    url: "/api/viewer/privacy/settings",
    path: "/api/viewer/privacy/settings",
    status: 200,
    kind: "json",
    auth: S,
    body: { pauseCollection: false },
  },
  {
    method: "get",
    url: "/api/viewer/privacy/data-summary",
    path: "/api/viewer/privacy/data-summary",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/viewer/privacy/deletion-status",
    path: "/api/viewer/privacy/deletion-status",
    status: 200,
    kind: "json",
    auth: S,
    optionalTopLevel: ["status", "requestedAt", "scheduledAt", "remainingDays", "canCancel"],
  },
  {
    method: "delete",
    url: "/api/viewer/privacy/messages",
    path: "/api/viewer/privacy/messages",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "delete",
    url: `/api/viewer/privacy/messages/${UUID}`,
    path: "/api/viewer/privacy/messages/{channelId}",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/api/viewer/privacy/export",
    path: "/api/viewer/privacy/export",
    status: 200,
    kind: "json",
    auth: S,
    body: {},
  },
  {
    method: "get",
    url: `/api/viewer/privacy/export/${UUID}`,
    path: "/api/viewer/privacy/export/{jobId}",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: `/api/viewer/privacy/export/${UUID}/download`,
    path: "/api/viewer/privacy/export/{jobId}/download",
    status: 200,
    kind: "download",
    auth: S,
  },
  {
    method: "post",
    url: "/api/viewer/privacy/delete-account",
    path: "/api/viewer/privacy/delete-account",
    status: 200,
    kind: "json",
    auth: S,
    body: {},
  },
  {
    method: "post",
    url: "/api/viewer/privacy/cancel-deletion",
    path: "/api/viewer/privacy/cancel-deletion",
    status: 200,
    kind: "json",
    auth: S,
    body: {},
  },
  // streamer me / settings / templates / games
  {
    method: "get",
    url: "/api/streamer/me/summary",
    path: "/api/streamer/me/summary",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/time-series",
    path: "/api/streamer/me/time-series",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/heatmap",
    path: "/api/streamer/me/heatmap",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/subscription-trend",
    path: "/api/streamer/me/subscription-trend",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/game-stats",
    path: "/api/streamer/me/game-stats",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/videos",
    path: "/api/streamer/me/videos",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/me/clips",
    path: "/api/streamer/me/clips",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/settings",
    path: "/api/streamer/settings",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/api/streamer/settings",
    path: "/api/streamer/settings",
    status: 200,
    kind: "json",
    auth: S,
    body: { title: "Live title" },
  },
  {
    method: "get",
    url: "/api/streamer/templates",
    path: "/api/streamer/templates",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/api/streamer/templates",
    path: "/api/streamer/templates",
    status: 201,
    kind: "json",
    auth: S,
    body: { templateName: "t1", title: "Live title" },
  },
  {
    method: "put",
    url: `/api/streamer/templates/${UUID}`,
    path: "/api/streamer/templates/{id}",
    status: 200,
    kind: "json",
    auth: S,
    body: { templateName: "t1", title: "Live title" },
  },
  {
    method: "delete",
    url: `/api/streamer/templates/${UUID}`,
    path: "/api/streamer/templates/{id}",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/games/search?q=just",
    path: "/api/streamer/games/search",
    status: 200,
    kind: "json",
    auth: S,
  },
  // revenue
  {
    method: "get",
    url: "/api/streamer/revenue/overview",
    path: "/api/streamer/revenue/overview",
    status: 200,
    kind: "json",
    auth: S,
    // monthToDate 本版選填（舊後端缺欄，前端強制處理缺欄）
    optionalTopLevel: ["monthToDate"],
  },
  {
    method: "get",
    url: "/api/streamer/revenue/subscriptions?days=30",
    path: "/api/streamer/revenue/subscriptions",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/revenue/bits?days=30",
    path: "/api/streamer/revenue/bits",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/revenue/top-supporters?limit=5",
    path: "/api/streamer/revenue/top-supporters",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "get",
    url: "/api/streamer/revenue/export?format=csv&days=30",
    path: "/api/streamer/revenue/export",
    status: 200,
    kind: "download",
    auth: S,
  },
  {
    method: "post",
    url: "/api/streamer/revenue/sync",
    path: "/api/streamer/revenue/sync",
    status: 200,
    kind: "json",
    auth: S,
    body: {},
  },
  // public streamer
  {
    method: "get",
    url: `/api/streamer/${UUID}/videos`,
    path: "/api/streamer/{streamerId}/videos",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: `/api/streamer/${UUID}/clips`,
    path: "/api/streamer/{streamerId}/clips",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: `/api/streamer/${UUID}/game-stats`,
    path: "/api/streamer/{streamerId}/game-stats",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: `/api/streamer/${UUID}/viewer-trends`,
    path: "/api/streamer/{streamerId}/viewer-trends",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: `/api/streamer/${UUID}/stream-hourly?sessionId=${UUID}&date=2026-03-30`,
    path: "/api/streamer/{streamerId}/stream-hourly",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: `/api/streamer/${UUID}/summary`,
    path: "/api/streamer/{streamerId}/summary",
    status: 200,
    kind: "json",
    auth: "none",
  },
  // extension
  {
    method: "post",
    url: "/api/extension/auth-token",
    path: "/api/extension/auth-token",
    status: 200,
    kind: "json",
    auth: S,
  },
  {
    method: "post",
    url: "/api/extension/heartbeat",
    path: "/api/extension/heartbeat",
    status: 200,
    kind: "json",
    auth: "extension",
    body: { channelName: "demo", timestamp: "2026-03-30T00:00:00.000Z", duration: 30 },
  },
  // health / misc
  {
    method: "get",
    url: "/api/health",
    path: "/api/health",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "get",
    url: "/api/health/ping",
    path: "/api/health/ping",
    status: 200,
    kind: "json",
    auth: "none",
  },
  {
    method: "post",
    url: "/api/client-error",
    path: "/api/client-error",
    status: 204,
    kind: "empty",
    auth: "none",
    body: { boundary: "global", message: "boom" },
  },
  {
    method: "post",
    url: "/api/csp-report",
    path: "/api/csp-report",
    status: 204,
    kind: "empty",
    auth: "none",
    body: {
      "csp-report": {
        "document-uri": "https://example.com/dashboard",
        "blocked-uri": "inline",
        "effective-directive": "script-src-elem",
        disposition: "report",
        "status-code": 200,
      },
    },
  },
  {
    method: "get",
    url: "/api/health/detailed",
    path: "/api/health/detailed",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".failedComponents", ".circuitBreaker"],
  },
  {
    method: "get",
    url: "/api/health/listeners",
    path: "/api/health/listeners",
    status: 200,
    kind: "json",
    auth: A,
  },
  {
    method: "get",
    url: "/api/health/distributed",
    path: "/api/health/distributed",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".currentInstance.channels"],
  },
  // admin performance
  {
    method: "get",
    url: "/api/admin/performance/stats",
    path: "/api/admin/performance/stats",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".alerts", ".circuitBreaker", ".data.unavailable"],
  },
  {
    method: "get",
    url: "/api/admin/performance/slow",
    path: "/api/admin/performance/slow",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".requests"],
  },
  {
    method: "get",
    url: "/api/admin/performance/queues",
    path: "/api/admin/performance/queues",
    status: 200,
    kind: "json",
    auth: A,
  },
  {
    method: "get",
    url: "/api/admin/performance/queues/failed",
    path: "/api/admin/performance/queues/failed",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".failedJobs"],
  },
  {
    method: "get",
    url: "/api/admin/performance/health",
    path: "/api/admin/performance/health",
    status: 200,
    kind: "json",
    auth: A,
    allowEmptyPaths: [".circuitBreaker"],
  },
  {
    method: "post",
    url: "/api/admin/performance/reset",
    path: "/api/admin/performance/reset",
    status: 200,
    kind: "json",
    auth: A,
    body: {},
  },
  // admin tokens
  {
    method: "get",
    url: "/api/admin/tokens/stats",
    path: "/api/admin/tokens/stats",
    status: 200,
    kind: "json",
    auth: A,
  },
  {
    method: "get",
    url: "/api/admin/tokens/last-validation",
    path: "/api/admin/tokens/last-validation",
    status: 200,
    kind: "json",
    auth: A,
    optionalTopLevel: ["message"],
  },
  {
    method: "get",
    url: "/api/admin/tokens/needs-refresh",
    path: "/api/admin/tokens/needs-refresh",
    status: 200,
    kind: "json",
    auth: A,
  },
  {
    method: "post",
    url: "/api/admin/tokens/validate-all",
    path: "/api/admin/tokens/validate-all",
    status: 200,
    kind: "json",
    auth: A,
    body: {},
    allowEmptyPaths: [".errors"],
  },
  {
    method: "post",
    url: "/api/admin/tokens/recover-invalid",
    path: "/api/admin/tokens/recover-invalid",
    status: 200,
    kind: "json",
    auth: A,
    body: {},
  },
  {
    method: "post",
    url: `/api/admin/tokens/${UUID}/validate`,
    path: "/api/admin/tokens/{tokenId}/validate",
    status: 200,
    kind: "json",
    auth: A,
    body: {},
  },
  {
    method: "patch",
    url: `/api/admin/tokens/${UUID}/status`,
    path: "/api/admin/tokens/{tokenId}/status",
    status: 200,
    kind: "json",
    auth: A,
    body: { status: "active" },
  },
  // monitoring compat redirects
  {
    method: "get",
    url: "/api/monitoring/performance",
    path: "/api/monitoring/performance",
    status: 302,
    kind: "redirect",
    auth: A,
  },
  {
    method: "get",
    url: "/api/monitoring/cache",
    path: "/api/monitoring/cache",
    status: 302,
    kind: "redirect",
    auth: A,
  },
  {
    method: "get",
    url: "/api/monitoring/memory",
    path: "/api/monitoring/memory",
    status: 302,
    kind: "redirect",
    auth: A,
  },
  {
    method: "get",
    url: "/api/monitoring/slow-requests",
    path: "/api/monitoring/slow-requests",
    status: 302,
    kind: "redirect",
    auth: A,
  },
  {
    method: "get",
    url: "/api/monitoring/health",
    path: "/api/monitoring/health",
    status: 302,
    kind: "redirect",
    auth: A,
  },
  {
    method: "post",
    url: "/api/monitoring/reset",
    path: "/api/monitoring/reset",
    status: 307,
    kind: "redirect",
    auth: A,
    body: {},
  },
  // eventsub / root
  {
    method: "get",
    url: "/eventsub/status",
    path: "/eventsub/status",
    status: 200,
    kind: "json",
    auth: A,
    // callbackUrl 未設定 EVENTSUB_CALLBACK_URL 時省略
    optionalTopLevel: ["callbackUrl"],
  },
  { method: "get", url: "/", path: "/", status: 200, kind: "text", auth: "none" },
];

/** 遞迴檢查：陣列非空（validator 不驗空陣列 items）。 */
function expectNonEmptyArrays(value: unknown, at: string, allowPaths: string[]): void {
  if (Array.isArray(value)) {
    if (value.length === 0 && !allowPaths.some((p) => at.endsWith(p))) {
      throw new Error(`${at} 回空陣列，items schema 未被驗證`);
    }
    value.forEach((item, i) => expectNonEmptyArrays(item, `${at}[${i}]`, allowPaths));
  } else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      expectNonEmptyArrays(v, `${at}.${key}`, allowPaths);
    }
  }
}

function hasNonNullLeaf(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some(hasNonNullLeaf);
  if (typeof value === "object") return Object.values(value).some(hasNonNullLeaf);
  return true;
}

describe("openapi 成功回應覆蓋", () => {
  beforeEach(() => {
    fs.writeFileSync("/tmp/aev-openapi-export.zip", "zip-content");
  });
  it.each(CASES.map((c) => [`${c.method.toUpperCase()} ${c.path}`, c] as const))(
    "%s 成功回應符合 openapi schema",
    async (_label, c) => {
      let req = request(app)[c.method](c.url);
      if (c.auth === "streamer") req = req.set("Cookie", authCookie());
      else if (c.auth === "admin") req = req.set("Cookie", authCookie(true));
      else if (c.auth === "extension") {
        req = req.set("Authorization", `Bearer ${signExtensionToken(UUID, 1)}`);
      }
      if (c.cookies === "refresh") {
        const refresh = signRefreshToken({
          streamerId: UUID,
          viewerId: UUID,
          twitchUserId: "111",
          displayName: "Demo",
          role: "streamer",
          tokenVersion: 1,
          fid: "fid-1",
          gen: 1,
        });
        req = req.set("Cookie", `refresh_token=${refresh}`);
      } else if (c.cookies) {
        req = req.set("Cookie", c.cookies);
      }
      if (c.headers) {
        for (const [k, v] of Object.entries(c.headers)) req = req.set(k, v);
      }
      if (c.body !== undefined) req = req.send(c.body);
      const res = await req;
      expect({ status: res.status, body: res.body, text: res.text?.slice(0, 200) }).toEqual(
        expect.objectContaining({ status: c.status })
      );
      if (c.kind === "json") {
        expectResponseMatchesSchema(doc, c.method, c.path, c.status, res.body);
        // 變異自測：刪掉任一頂層欄位必須被 schema 擋下（寬鬆 schema 假綠防線）
        if (res.body && typeof res.body === "object" && !Array.isArray(res.body)) {
          const schema = responseSchema(doc, c.method, c.path, c.status);
          for (const key of Object.keys(res.body)) {
            if (c.optionalTopLevel?.includes(key)) continue;
            const mutated = { ...res.body };
            delete mutated[key];
            const errors = validateAgainstSchema(doc, schema, mutated);
            if (errors.length === 0) {
              throw new Error(
                `${c.method.toUpperCase()} ${c.path} 刪欄位 ${key} 仍通過 schema（schema 太寬鬆）`
              );
            }
          }
        }
        expectNonEmptyArrays(res.body, c.path, c.allowEmptyPaths ?? []);
        if (!c.allowAllNull) {
          expect(hasNonNullLeaf(res.body)).toBe(true);
        }
      } else if (c.kind === "redirect") {
        expect(res.headers.location).toBeTruthy();
      } else if (c.kind === "download") {
        expect(res.headers["content-type"]).toBeTruthy();
        expect(res.text.length + (res.body ? JSON.stringify(res.body).length : 0)).toBeGreaterThan(
          0
        );
      } else if (c.kind === "text") {
        expect(res.text.length).toBeGreaterThan(0);
      }
    }
  );

  it("測試表涵蓋 openapi.yaml 全部操作（新增操作未登記即紅）", () => {
    const ops: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of Object.keys(item as Record<string, unknown>)) {
        if (["get", "post", "put", "patch", "delete"].includes(method)) {
          ops.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    const covered = new Set(CASES.map((c) => `${c.method.toUpperCase()} ${c.path}`));
    const missing = ops.filter((op) => !covered.has(op));
    const extra = [...covered].filter((op) => !ops.includes(op));
    expect({ total: ops.length, covered: covered.size, missing, extra }).toEqual({
      total: ops.length,
      covered: ops.length,
      missing: [],
      extra: [],
    });
  });
});
