/**
 * 第 6 輪審查 YE（OpenAPI 合約覆蓋盤點與補強）：86 操作中真回應 schema
 * 驗證原本只涵蓋 11 個成功操作；94 個已文件化 4xx/5xx 有 83 個無 body
 * schema（產生型別 content?: never，等於宣稱無 body），且多個 handler
 * 專屬狀態碼未文件化（health 503、perf health 503、reset 403、heartbeat
 * 400/503、revenue sync 403/504/507、exchange 409/504、settings 403、
 * export download 404/410、logout/consent/channels/stats 401）。
 * 本檔以真 handler 回應驗證本批補文件化的高風險端點（mock 只到 I/O
 * 邊界：prisma/佇列/ingest 結果，被斷言欄位由真程式組裝），錯誤案例
 * 一律同時斷言 status 與 code（Error.code 只是任意字串，只過 schema
 * 幾乎沒有意義）。其餘端點的狀態碼文件化由 openapi-routes.test.ts
 * 靜態鎖定；無 body schema 已由 YJ 以 components/responses 共用
 * 元件根治（ZO+ZP 後 271 個 $ref + 8 個 inline 特殊，含 86 操作 500
 * 文件化，稽核在
 * test-helpers/openapi-error-audit.ts，401 全掃與非 401 真回應在
 * openapi-unauthorized-scan / openapi-error-real-app 兩檔）。
 */

jest.mock("../db/prisma", () => ({
  prisma: { $queryRaw: jest.fn() },
}));

jest.mock("../services/chat-listener-manager", () => ({
  chatListenerManager: {
    getHealthStatus: jest.fn().mockReturnValue({ status: "healthy" }),
    getStats: jest.fn().mockReturnValue({}),
    getChannels: jest.fn().mockReturnValue([]),
  },
}));

jest.mock("../services/twitch-chat.service", () => ({
  twurpleChatService: {
    getStatus: jest.fn().mockReturnValue({ connected: true, channelCount: 0 }),
    isUnavailable: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../services/distributed-coordinator", () => ({
  distributedCoordinator: {
    getAllInstances: jest.fn().mockResolvedValue([]),
    getChannelLocks: jest.fn().mockResolvedValue([]),
    getInstanceId: jest.fn().mockReturnValue("inst-1"),
    getAcquiredChannels: jest.fn().mockReturnValue([]),
  },
}));

jest.mock("../utils/cache-manager", () => ({
  cacheManager: {
    getStats: jest.fn().mockReturnValue({ hits: 0, misses: 0, size: 0 }),
    resetStats: jest.fn(),
  },
}));

jest.mock("../utils/migration-guard", () => ({
  getPendingMigrations: jest.fn().mockResolvedValue([]),
}));

jest.mock("../utils/performance-monitor", () => ({
  performanceMonitor: {
    getStats: jest.fn(),
    getSlowRequests: jest.fn().mockReturnValue([]),
    reset: jest.fn(),
  },
  performanceLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  API_SLOW_THRESHOLD_MS: 500,
}));

jest.mock("../utils/revenue-sync-queue", () => ({
  revenueSyncQueue: {
    getStatus: jest.fn().mockResolvedValue({ oldestWaitingMs: 0, failedRatioPercent: 0 }),
    getDiagnostics: jest.fn().mockResolvedValue({}),
  },
}));

jest.mock("../utils/data-export-queue", () => ({
  dataExportQueue: {
    getStatus: jest.fn().mockResolvedValue({ oldestWaitingMs: 0, failedRatioPercent: 0 }),
    getDiagnostics: jest.fn().mockResolvedValue({}),
  },
}));

jest.mock("../utils/redis-client", () => ({
  getRedisCircuitBreakerStats: jest.fn().mockReturnValue({ state: "closed" }),
}));

jest.mock("../utils/job-circuit-breaker", () => ({
  getJobCircuitBreakerSnapshot: jest.fn().mockReturnValue({}),
}));

jest.mock("../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
  getViewerTokenVersion: jest.fn(),
  refreshViewerAuthSnapshot: jest.fn(),
  invalidateViewerAuthSnapshot: jest.fn(),
}));

jest.mock("../modules/extension/heartbeat-ingest.service", () => ({
  ingestHeartbeat: jest.fn(),
}));

import express from "express";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";

import { healthRoutes } from "../modules/admin/health.routes";
import { resetHealthCacheForTests } from "../modules/admin/health.service";
import { performanceRoutes } from "../modules/admin/performance.routes";
import { requireAdmin, requireAuth, resolveLogoutUser } from "../modules/auth/auth.middleware";
import { postHeartbeatHandler } from "../modules/extension/extension.controller";
import type { ExtensionAuthRequest } from "../modules/extension/extension.middleware";
import { ingestHeartbeat } from "../modules/extension/heartbeat-ingest.service";
import { prisma } from "../db/prisma";
import { getViewerTokenVersion } from "../services/viewer-auth-snapshot.service";
import { signAccessToken } from "../utils/jwt.utils";
import { performanceMonitor } from "../utils/performance-monitor";
import {
  expectResponseMatchesSchema,
  loadOpenApi,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";

const doc = loadOpenApi();
const queryRaw = prisma.$queryRaw as jest.Mock;
const getStats = performanceMonitor.getStats as jest.Mock;
const ingest = ingestHeartbeat as jest.Mock;

const healthApp = express();
healthApp.use("/api/health", healthRoutes);

const perfApp = express();
perfApp.use("/api/admin/performance", performanceRoutes);

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = JSON.parse(JSON.stringify(body)) as unknown;
      return this;
    },
  };
  return res;
}

describe("health 回應符合 openapi schema（YE）", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetHealthCacheForTests();
  });

  it("GET /api/health/ping 符合 PingResponse", async () => {
    const res = await request(healthApp).get("/api/health/ping");
    expect(res.status).toBe(200);
    expectResponseMatchesSchema(doc, "get", "/api/health/ping", 200, res.body);
  });

  it("GET /api/health 200 符合 HealthResponse（status 只剩 healthy）", async () => {
    queryRaw.mockResolvedValue([{ "1": 1 }]);
    const res = await request(healthApp).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("healthy");
    expectResponseMatchesSchema(doc, "get", "/api/health", 200, res.body);
  });

  it("GET /api/health DB 失敗 503 符合 HealthUnhealthyResponse，失敗快取帶 cached", async () => {
    queryRaw.mockRejectedValue(new Error("db down"));
    const first = await request(healthApp).get("/api/health");
    expect(first.status).toBe(503);
    expect(first.body.code).toBe("SERVICE_UNAVAILABLE");
    expect(first.body).not.toHaveProperty("cached");
    expectResponseMatchesSchema(doc, "get", "/api/health", 503, first.body);

    const cached = await request(healthApp).get("/api/health");
    expect(cached.status).toBe(503);
    expect(cached.body.cached).toBe(true);
    expectResponseMatchesSchema(doc, "get", "/api/health", 503, cached.body);
  });

  it("變異自測：503 刪 code、degraded 改型別都會紅", async () => {
    queryRaw.mockRejectedValue(new Error("db down"));
    const res = await request(healthApp).get("/api/health");
    const schema = responseSchema(doc, "get", "/api/health", 503);
    const { code: _code, ...withoutCode } = res.body as Record<string, unknown>;
    expect(validateAgainstSchema(doc, schema, withoutCode).length).toBeGreaterThan(0);
    expect(
      validateAgainstSchema(doc, schema, { ...res.body, degraded: "yes" }).length
    ).toBeGreaterThan(0);
  });
});

describe("admin performance health/reset 回應符合 openapi schema（YE）", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    getStats.mockReturnValue({
      totalRequests: 10,
      averageResponseTime: 120,
      p95: 300,
      slowRequests: 1,
    });
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it("GET performance/health 200 符合 PerformanceHealthResponse（具體 data 形狀）", async () => {
    const res = await request(perfApp).get("/api/admin/performance/health");
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("healthy");
    expectResponseMatchesSchema(doc, "get", "/api/admin/performance/health", 200, res.body);
  });

  it("GET performance/health degraded 回 503 且形狀同 200", async () => {
    getStats.mockReturnValue({
      totalRequests: 10,
      averageResponseTime: 900,
      p95: 300,
      slowRequests: 1,
    });
    const res = await request(perfApp).get("/api/admin/performance/health");
    expect(res.status).toBe(503);
    expect(res.body.data.status).toBe("degraded");
    expectResponseMatchesSchema(doc, "get", "/api/admin/performance/health", 503, res.body);
  });

  it("requireAuth 基礎設施例外回 503 Error，符合 perf health 503 anyOf 第二分支（YJ）", async () => {
    (getViewerTokenVersion as jest.Mock).mockRejectedValue(new Error("db down"));
    const token = signAccessToken({
      viewerId: "viewer-1",
      twitchUserId: "111",
      displayName: "Streamer",
      role: "streamer",
      tokenVersion: 1,
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await requireAuth(
      { cookies: { auth_token: token } } as unknown as Request,
      res as unknown as Response,
      next
    );
    expect(res.statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
    expect((res.body as { code: string }).code).toBe("SERVICE_UNAVAILABLE");
    expectResponseMatchesSchema(doc, "get", "/api/admin/performance/health", 503, res.body);
  });

  it("變異自測：刪 data.metrics.p95 會紅（泛型 data 任意物件時抓不到）", async () => {
    const res = await request(perfApp).get("/api/admin/performance/health");
    const schema = responseSchema(doc, "get", "/api/admin/performance/health", 200);
    const mutated = JSON.parse(JSON.stringify(res.body)) as {
      data: { metrics: Record<string, unknown> };
    };
    delete mutated.data.metrics.p95;
    expect(validateAgainstSchema(doc, schema, mutated).length).toBeGreaterThan(0);
  });

  it("POST performance/reset production 403 符合 AdminErrorResponse 分支", async () => {
    process.env.NODE_ENV = "production";
    const res = await request(perfApp).post("/api/admin/performance/reset");
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: "FORBIDDEN" });
    expectResponseMatchesSchema(doc, "post", "/api/admin/performance/reset", 403, res.body);
  });

  it("requireAdmin 非管理員 403 符合 reset 403 的 Error 分支（anyOf 兩形狀）", () => {
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    requireAdmin(
      { user: { twitchUserId: "not-admin" } } as unknown as Request,
      res as unknown as Response,
      next
    );
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
    expect((res.body as { code: string }).code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "post", "/api/admin/performance/reset", 403, res.body);
  });

  it("變異自測：reset 403 success 改 true 兩分支都不合", async () => {
    process.env.NODE_ENV = "production";
    const res = await request(perfApp).post("/api/admin/performance/reset");
    const schema = responseSchema(doc, "post", "/api/admin/performance/reset", 403);
    expect(
      validateAgainstSchema(doc, schema, { ...res.body, success: true }).length
    ).toBeGreaterThan(0);
  });
});

describe("extension heartbeat 回應符合 openapi schema（YE）", () => {
  async function callHeartbeat(viewerId: string | undefined) {
    const res = mockRes();
    const req = {
      extensionUser: viewerId ? { viewerId } : undefined,
      body: { channelName: "demo", timestamp: new Date().toISOString(), duration: 60 },
    } as unknown as ExtensionAuthRequest;
    await postHeartbeatHandler(req, res as unknown as Response);
    return res;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    [{ kind: "paused" }, { success: true, ignored: "paused" }],
    [{ kind: "stale" }, { success: true, ignored: "stale" }],
    [{ kind: "deduped" }, { success: true, deduped: true }],
    [{ kind: "channel-not-tracked" }, { success: true, message: "Channel not tracked" }],
    [{ kind: "accepted" }, { success: true }],
  ])("ingest %o 回 200 符合 HeartbeatResponse", async (result, expected) => {
    ingest.mockResolvedValue(result);
    const res = await callHeartbeat("viewer-1");
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(expected);
    expectResponseMatchesSchema(doc, "post", "/api/extension/heartbeat", 200, res.body);
  });

  it("ingest invalid 回 400 Error（BAD_REQUEST）", async () => {
    ingest.mockResolvedValue({ kind: "invalid", message: "timestamp too far in future" });
    const res = await callHeartbeat("viewer-1");
    expect(res.statusCode).toBe(400);
    expect((res.body as { code: string }).code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "post", "/api/extension/heartbeat", 400, res.body);
  });

  it("ingest shutting-down 回 503 Error（SERVICE_UNAVAILABLE，可重試）", async () => {
    ingest.mockResolvedValue({ kind: "shutting-down" });
    const res = await callHeartbeat("viewer-1");
    expect(res.statusCode).toBe(503);
    expect((res.body as { code: string }).code).toBe("SERVICE_UNAVAILABLE");
    expectResponseMatchesSchema(doc, "post", "/api/extension/heartbeat", 503, res.body);
  });

  it("無 extensionUser 回 401 Error", async () => {
    const res = await callHeartbeat(undefined);
    expect(res.statusCode).toBe(401);
    expect((res.body as { code: string }).code).toBe("UNAUTHORIZED");
    expectResponseMatchesSchema(doc, "post", "/api/extension/heartbeat", 401, res.body);
  });
});

describe("logout 401 符合 openapi schema（YE）", () => {
  it("resolveLogoutUser 無 cookie 回 401 Error（前端視為已撤銷）", async () => {
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await resolveLogoutUser(
      { cookies: {} } as unknown as Request,
      res as unknown as Response,
      next
    );
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
    expect((res.body as { code: string }).code).toBe("UNAUTHORIZED");
    expectResponseMatchesSchema(doc, "post", "/api/auth/logout", 401, res.body);
  });
});
