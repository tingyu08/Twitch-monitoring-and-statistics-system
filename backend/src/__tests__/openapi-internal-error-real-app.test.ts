/**
 * 第 6 輪審查 ZP（DOC-4）：500 handler 專屬形狀真回應驗證。
 *
 * 全域層 Error 形狀已由 openapi-internal-error-scan.test.ts 全掃
 * 86 操作；本檔逐一觸發 handler 層形狀：admin 12 操作 success
 * envelope（anyOf 本身分不出分支，另斷言 success:false）、
 * health/detailed status 形狀、revenue export PDF suggestion 與
 * CSV 一般形狀、consent 無 try/catch 走全域 handler、auth 三個
 * 專屬 code。mock 只到 service/job 邊界，被斷言形狀由真 handler
 * 組裝；與既有 real-app 分檔避免共用 IP 限流桶。
 */
import request from "supertest";

import { expectResponseMatchesSchema, loadOpenApi } from "../../test-helpers/openapi-schema";
import { signAccessToken, signRefreshToken } from "../utils/jwt.utils";

process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const loadModule = <T>(modulePath: string): T => require(modulePath) as T;

const doc = loadOpenApi();
const adminCookie = `auth_token=${signAccessToken({
  streamerId: "streamer-1",
  twitchUserId: "999",
  displayName: "Admin",
  role: "streamer",
})}`;
const streamerCookie = `auth_token=${signAccessToken({
  streamerId: "streamer-1",
  viewerId: "viewer-1",
  twitchUserId: "111",
  displayName: "Streamer",
  role: "streamer",
})}`;
const validUuid = "00000000-0000-4000-8000-000000000001";
const boom = () => new Error("ZP forced failure");

describe("admin 12 操作 handler 500 envelope 符合 AdminInternalError（ZP）", () => {
  const originalAllowlist = process.env.ADMIN_TWITCH_USER_IDS;

  beforeEach(() => {
    process.env.ADMIN_TWITCH_USER_IDS = "999";
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalAllowlist === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = originalAllowlist;
    }
  });

  const cases: Array<{
    label: string;
    method: "get" | "post" | "patch";
    url: string;
    pathName: string;
    body?: Record<string, unknown>;
    arrange: () => void;
  }> = [
    {
      label: "performance/stats",
      method: "get",
      url: "/api/admin/performance/stats",
      pathName: "/api/admin/performance/stats",
      arrange: () => {
        const { performanceMonitor } = loadModule<typeof import("../utils/performance-monitor")>(
          "../utils/performance-monitor"
        );
        jest.spyOn(performanceMonitor, "getStats").mockImplementation(() => {
          throw boom();
        });
      },
    },
    {
      label: "performance/slow",
      method: "get",
      url: "/api/admin/performance/slow",
      pathName: "/api/admin/performance/slow",
      arrange: () => {
        const { performanceMonitor } = loadModule<typeof import("../utils/performance-monitor")>(
          "../utils/performance-monitor"
        );
        jest.spyOn(performanceMonitor, "getSlowRequests").mockImplementation(() => {
          throw boom();
        });
      },
    },
    {
      label: "performance/queues",
      method: "get",
      url: "/api/admin/performance/queues",
      pathName: "/api/admin/performance/queues",
      arrange: () => {
        const { revenueSyncQueue } = loadModule<typeof import("../utils/revenue-sync-queue")>(
          "../utils/revenue-sync-queue"
        );
        jest.spyOn(revenueSyncQueue, "getStatus").mockRejectedValue(boom());
      },
    },
    {
      label: "performance/queues/failed",
      method: "get",
      url: "/api/admin/performance/queues/failed",
      pathName: "/api/admin/performance/queues/failed",
      arrange: () => {
        const { revenueSyncQueue } = loadModule<typeof import("../utils/revenue-sync-queue")>(
          "../utils/revenue-sync-queue"
        );
        jest.spyOn(revenueSyncQueue, "getDiagnostics").mockRejectedValue(boom());
      },
    },
    {
      label: "performance/health",
      method: "get",
      url: "/api/admin/performance/health",
      pathName: "/api/admin/performance/health",
      arrange: () => {
        const { performanceMonitor } = loadModule<typeof import("../utils/performance-monitor")>(
          "../utils/performance-monitor"
        );
        jest.spyOn(performanceMonitor, "getStats").mockImplementation(() => {
          throw boom();
        });
      },
    },
    {
      label: "performance/reset",
      method: "post",
      url: "/api/admin/performance/reset",
      pathName: "/api/admin/performance/reset",
      body: {},
      arrange: () => {
        const { performanceMonitor } = loadModule<typeof import("../utils/performance-monitor")>(
          "../utils/performance-monitor"
        );
        jest.spyOn(performanceMonitor, "reset").mockImplementation(() => {
          throw boom();
        });
      },
    },
    {
      label: "tokens/stats",
      method: "get",
      url: "/api/admin/tokens/stats",
      pathName: "/api/admin/tokens/stats",
      arrange: () => {
        const { tokenValidationService } = loadModule<
          typeof import("../services/token-validation.service")
        >("../services/token-validation.service");
        jest.spyOn(tokenValidationService, "getTokenStats").mockRejectedValue(boom());
      },
    },
    {
      label: "tokens/needs-refresh",
      method: "get",
      url: "/api/admin/tokens/needs-refresh",
      pathName: "/api/admin/tokens/needs-refresh",
      arrange: () => {
        const { tokenValidationService } = loadModule<
          typeof import("../services/token-validation.service")
        >("../services/token-validation.service");
        jest.spyOn(tokenValidationService, "getTokensNeedingRefresh").mockRejectedValue(boom());
      },
    },
    {
      label: "tokens/validate-all",
      method: "post",
      url: "/api/admin/tokens/validate-all",
      pathName: "/api/admin/tokens/validate-all",
      body: {},
      arrange: () => {
        const job = loadModule<typeof import("../services/token-validation-job.service")>(
          "../services/token-validation-job.service"
        );
        jest.spyOn(job, "validateTokensJob").mockRejectedValue(boom());
      },
    },
    {
      label: "tokens/recover-invalid",
      method: "post",
      url: "/api/admin/tokens/recover-invalid",
      pathName: "/api/admin/tokens/recover-invalid",
      body: {},
      arrange: () => {
        const { tokenValidationService } = loadModule<
          typeof import("../services/token-validation.service")
        >("../services/token-validation.service");
        jest
          .spyOn(tokenValidationService, "recoverInvalidTokensWithRefresh")
          .mockRejectedValue(boom());
      },
    },
    {
      label: "tokens/{tokenId}/validate",
      method: "post",
      url: `/api/admin/tokens/${validUuid}/validate`,
      pathName: "/api/admin/tokens/{tokenId}/validate",
      body: {},
      arrange: () => {
        const { tokenValidationService } = loadModule<
          typeof import("../services/token-validation.service")
        >("../services/token-validation.service");
        jest.spyOn(tokenValidationService, "validateAndUpdateToken").mockRejectedValue(boom());
      },
    },
    {
      label: "tokens/{tokenId}/status",
      method: "patch",
      url: `/api/admin/tokens/${validUuid}/status`,
      pathName: "/api/admin/tokens/{tokenId}/status",
      body: { status: "revoked" },
      arrange: () => {
        const { tokenValidationService } = loadModule<
          typeof import("../services/token-validation.service")
        >("../services/token-validation.service");
        jest.spyOn(tokenValidationService, "markTokenStatus").mockRejectedValue(boom());
      },
    },
  ];

  it.each(cases.map((c) => [c.label, c] as const))(
    "%s 回 500 success envelope 且符合 schema",
    async (_label, c) => {
      c.arrange();
      let req = request(app)[c.method](c.url).set("Cookie", adminCookie);
      if (c.body) req = req.send(c.body);
      const res = await req;
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe("INTERNAL_ERROR");
      expect(typeof res.body.error).toBe("string");
      expectResponseMatchesSchema(doc, c.method, c.pathName, 500, res.body);
    }
  );

  it("health/detailed handler 失敗回 status 形狀且符合 anyOf schema", async () => {
    const { chatListenerManager } = loadModule<typeof import("../services/chat-listener-manager")>(
      "../services/chat-listener-manager"
    );
    jest.spyOn(chatListenerManager, "getHealthStatus").mockImplementation(() => {
      throw boom();
    });
    const res = await request(app).get("/api/health/detailed").set("Cookie", adminCookie);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ status: "error", code: "INTERNAL_ERROR" });
    expect(typeof res.body.timestamp).toBe("string");
    expectResponseMatchesSchema(doc, "get", "/api/health/detailed", 500, res.body);
  });

  // ZW：distributed 查詢失敗回已文件化的 InternalError 形狀
  // （不再以空陣列假裝沒有實例/鎖）；成功形狀一併驗 schema
  it("health/distributed 查詢失敗回 InternalError 形狀且符合 schema（ZW）", async () => {
    const { distributedCoordinator } = loadModule<
      typeof import("../services/distributed-coordinator")
    >("../services/distributed-coordinator");
    jest.spyOn(distributedCoordinator, "getAllInstances").mockRejectedValue(boom());
    const res = await request(app).get("/api/health/distributed").set("Cookie", adminCookie);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
    expectResponseMatchesSchema(doc, "get", "/api/health/distributed", 500, res.body);
  });

  it("health/distributed 成功回應符合 schema（ZW）", async () => {
    const { distributedCoordinator } = loadModule<
      typeof import("../services/distributed-coordinator")
    >("../services/distributed-coordinator");
    jest.spyOn(distributedCoordinator, "getAllInstances").mockResolvedValue([
      {
        instanceId: "inst-1",
        channelCount: 1,
        lastHeartbeat: new Date("2026-01-01T00:00:00Z"),
        isHealthy: true,
      },
    ]);
    jest.spyOn(distributedCoordinator, "getChannelLocks").mockResolvedValue([
      {
        channelId: "chan1",
        instanceId: "inst-1",
        lastHeartbeat: new Date("2026-01-01T00:00:30Z"),
        acquiredAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    const res = await request(app).get("/api/health/distributed").set("Cookie", adminCookie);
    expect(res.status).toBe(200);
    expectResponseMatchesSchema(doc, "get", "/api/health/distributed", 200, res.body);
  });
});

describe("其餘 handler 專屬 500 形狀符合 schema（ZP）", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("revenue export PDF 失敗回 suggestion 形狀", async () => {
    const { revenueService } = loadModule<typeof import("../modules/streamer/revenue.service")>(
      "../modules/streamer/revenue.service"
    );
    jest.spyOn(revenueService, "getSubscriptionStats").mockRejectedValue(boom());
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=pdf&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(typeof res.body.suggestion).toBe("string");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 500, res.body);
  });

  it("revenue export PDF 渲染中途失敗回 JSON 500 且不帶 PDF header（ZP）", async () => {
    const { revenueService } = loadModule<typeof import("../modules/streamer/revenue.service")>(
      "../modules/streamer/revenue.service"
    );
    jest.spyOn(revenueService, "getSubscriptionStats").mockResolvedValue([]);
    jest.spyOn(revenueService, "getBitsStats").mockResolvedValue([]);
    // estimatedMonthlyRevenue 缺失使渲染中途 toFixed 拋錯（header 已設定、已 pipe）
    jest
      .spyOn(revenueService, "getRevenueOverview")
      .mockResolvedValue({ subscriptions: {}, stale: false } as never);
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=pdf&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.headers["content-disposition"]).toBeUndefined();
    expect(res.body).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(typeof res.body.suggestion).toBe("string");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 500, res.body);
  });

  it("revenue export CSV 資料失敗回一般 Error 形狀（同一 schema）", async () => {
    const exportService = loadModule<typeof import("../modules/streamer/revenue-export.service")>(
      "../modules/streamer/revenue-export.service"
    );
    jest.spyOn(exportService, "getRevenueCsvExportData").mockRejectedValue(boom());
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=csv&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Failed to export report", code: "INTERNAL_ERROR" });
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 500, res.body);
  });

  it("consent service 失敗無 handler catch、走全域 handler 回 Error 形狀", async () => {
    const viewerService = loadModule<typeof import("../modules/viewer/viewer.service")>(
      "../modules/viewer/viewer.service"
    );
    jest.spyOn(viewerService, "recordConsent").mockRejectedValue(boom());
    const res = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", streamerCookie)
      .send({ consented: true });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
    expectResponseMatchesSchema(doc, "post", "/api/viewer/consent", 500, res.body);
  });

  it("exchange 失敗回 500 AUTH_EXCHANGE_FAILED", async () => {
    const authService = loadModule<typeof import("../modules/auth/auth.service")>(
      "../modules/auth/auth.service"
    );
    jest.spyOn(authService, "handleStreamerTwitchCallback").mockRejectedValue(boom());
    const res = await request(app).post("/auth/twitch/exchange").send({ code: "x" });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("AUTH_EXCHANGE_FAILED");
    expectResponseMatchesSchema(doc, "post", "/auth/twitch/exchange", 500, res.body);
  });

  it("refresh 輪換失敗回 500 AUTH_REFRESH_FAILED 且不清 cookie", async () => {
    const family = loadModule<typeof import("../services/refresh-token-family.service")>(
      "../services/refresh-token-family.service"
    );
    jest.spyOn(family, "rotateRefreshTokenFamily").mockRejectedValue(boom());
    const refresh = signRefreshToken({
      streamerId: "streamer-1",
      viewerId: "viewer-1",
      twitchUserId: "111",
      displayName: "Streamer",
      role: "streamer",
      tokenVersion: 0,
      fid: "family-1",
      gen: 0,
    });
    const res = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", `refresh_token=${refresh}`);
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("AUTH_REFRESH_FAILED");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expectResponseMatchesSchema(doc, "post", "/api/auth/refresh", 500, res.body);
  });

  it("socket-token 核發失敗回 500 AUTH_SOCKET_TOKEN_FAILED", async () => {
    const snapshot = loadModule<typeof import("../services/viewer-auth-snapshot.service")>(
      "../services/viewer-auth-snapshot.service"
    );
    // requireAuth 先查 tokenVersion（放行），handler 查 snapshot 失敗才 500
    jest.spyOn(snapshot, "getViewerTokenVersion").mockResolvedValue(0);
    jest.spyOn(snapshot, "getViewerAuthSnapshotById").mockRejectedValue(boom());
    const cookie = `auth_token=${signAccessToken({
      streamerId: "streamer-1",
      viewerId: "viewer-1",
      twitchUserId: "111",
      displayName: "Streamer",
      role: "streamer",
      tokenVersion: 0,
    })}`;
    const res = await request(app).post("/api/auth/socket-token").set("Cookie", cookie);
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("AUTH_SOCKET_TOKEN_FAILED");
    expectResponseMatchesSchema(doc, "post", "/api/auth/socket-token", 500, res.body);
  });
});
