/**
 * performance.routes.ts 單元測試
 */

jest.mock("../../../utils/performance-monitor", () => ({
  performanceMonitor: {
    getStats: jest.fn().mockReturnValue({
      totalRequests: 100,
      averageResponseTime: 120,
      p95: 300,
      slowRequests: 5,
    }),
    getSlowRequests: jest.fn().mockReturnValue([
      { path: "/api/test", duration: 600 },
      { path: "/api/other", duration: 700 },
    ]),
    reset: jest.fn(),
  },
  performanceLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  API_SLOW_THRESHOLD_MS: 500,
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getStats: jest.fn().mockReturnValue({ hits: 50, misses: 10, size: 60 }),
    resetStats: jest.fn(),
  },
}));

jest.mock("../../../utils/revenue-sync-queue", () => ({
  revenueSyncQueue: {
    getStatus: jest.fn().mockResolvedValue({
      pending: 0,
      processing: 0,
      failed: 0,
      completed: 10,
      oldestWaitingMs: 0,
      failedRatioPercent: 0,
    }),
    getDiagnostics: jest.fn().mockResolvedValue({ failed: [], recent: [] }),
  },
}));

jest.mock("../../../utils/data-export-queue", () => ({
  dataExportQueue: {
    getStatus: jest.fn().mockResolvedValue({
      pending: 0,
      processing: 0,
      failed: 0,
      completed: 5,
      oldestWaitingMs: 0,
      failedRatioPercent: 0,
    }),
    getDiagnostics: jest.fn().mockResolvedValue({ failed: [], recent: [] }),
  },
}));

jest.mock("../../../utils/redis-client", () => ({
  getRedisCircuitBreakerStats: jest.fn().mockReturnValue({ state: "closed", failures: 0 }),
}));

jest.mock("../../../utils/job-circuit-breaker", () => ({
  getJobCircuitBreakerSnapshot: jest.fn().mockReturnValue({ jobs: {} }),
}));

import request from "supertest";
import express from "express";
import { monitoringCompatRoutes, performanceRoutes } from "../performance.routes";
import { cacheManager } from "../../../utils/cache-manager";
import { revenueSyncQueue } from "../../../utils/revenue-sync-queue";
import { dataExportQueue } from "../../../utils/data-export-queue";
import { performanceMonitor, performanceLogger } from "../../../utils/performance-monitor";

const app = express();
app.use(express.json());
app.use("/api/admin/performance", performanceRoutes);
app.use("/api/monitoring", monitoringCompatRoutes);

describe("performance.routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // restore defaults
    (revenueSyncQueue.getStatus as jest.Mock).mockResolvedValue({
      pending: 0,
      processing: 0,
      failed: 0,
      completed: 10,
      oldestWaitingMs: 0,
      failedRatioPercent: 0,
    });
    (dataExportQueue.getStatus as jest.Mock).mockResolvedValue({
      pending: 0,
      processing: 0,
      failed: 0,
      completed: 5,
      oldestWaitingMs: 0,
      failedRatioPercent: 0,
    });
    (performanceMonitor.getStats as jest.Mock).mockReturnValue({
      totalRequests: 100,
      averageResponseTime: 120,
      p95: 300,
      slowRequests: 5,
    });
  });

  // ====================================================
  // GET /stats
  // ====================================================
  describe("GET /stats", () => {
    it("returns 200 with performance stats", async () => {
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty("api");
      expect(res.body.data).toHaveProperty("cache");
      expect(res.body.data).toHaveProperty("memory");
      expect(res.body.data).toHaveProperty("queues");
    });

    it("pushes alert when revenue queue oldestWaitingMs > 120s", async () => {
      (revenueSyncQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 200000,
        failedRatioPercent: 0,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(performanceLogger.warn).toHaveBeenCalled();
    });

    it("pushes alert when export queue oldestWaitingMs > 300s", async () => {
      (dataExportQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 400000,
        failedRatioPercent: 0,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(performanceLogger.warn).toHaveBeenCalled();
    });

    // ZF：active 年齡告警（processor 卡住但無人排隊時 waiting 不響）
    it("pushes alert when revenue queue oldestActiveMs > 180s (ZF)", async () => {
      (revenueSyncQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 0,
        oldestActiveMs: 200000,
        failedRatioPercent: 0,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(res.body.data.alerts).toContain("Revenue queue active oldest > 180s");
    });

    it("pushes alert when export queue oldestActiveMs > 1800s (ZF)", async () => {
      (dataExportQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 0,
        oldestActiveMs: 1900000,
        failedRatioPercent: 0,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(res.body.data.alerts).toContain("Export queue active oldest > 1800s");
    });

    it("pushes alert when revenue failedRatioPercent > 5%", async () => {
      (revenueSyncQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 0,
        failedRatioPercent: 10,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(performanceLogger.warn).toHaveBeenCalled();
    });

    it("pushes alert when export failedRatioPercent > 10%", async () => {
      (dataExportQueue.getStatus as jest.Mock).mockResolvedValue({
        oldestWaitingMs: 0,
        failedRatioPercent: 15,
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(performanceLogger.warn).toHaveBeenCalled();
    });

    // AES（#65）：Redis 斷線只降級佇列欄位，其餘統計照回不整支 500
    it("degrades queue field instead of 500 when queue status throws (AES)", async () => {
      (revenueSyncQueue.getStatus as jest.Mock).mockRejectedValue(new Error("queue error"));
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.queues.revenueSync).toBeNull();
      expect(res.body.data.queues.dataExport).not.toBeNull();
      expect(res.body.data.unavailable).toEqual(["revenueSync"]);
      expect(res.body.data.alerts).toContain("Revenue queue stats unavailable");
      expect(res.body.data.api).toBeDefined();
      expect(res.body.data.memory).toBeDefined();
    });

    it("returns 200 with both queues unavailable when Redis is down (AES)", async () => {
      (revenueSyncQueue.getStatus as jest.Mock).mockRejectedValue(new Error("redis down"));
      (dataExportQueue.getStatus as jest.Mock).mockRejectedValue(new Error("redis down"));
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(200);
      expect(res.body.data.queues).toEqual({ revenueSync: null, dataExport: null });
      expect(res.body.data.unavailable).toEqual(["revenueSync", "dataExport"]);
    });

    it("returns 500 when getStats throws synchronously", async () => {
      (performanceMonitor.getStats as jest.Mock).mockImplementation(() => {
        throw new Error("sync fail");
      });
      const res = await request(app).get("/api/admin/performance/stats");
      expect(res.status).toBe(500);
      expect(res.body.error).toBe("Failed to retrieve performance statistics");
      expect(res.body.code).toBe("INTERNAL_ERROR");
    });
  });

  // ====================================================
  // GET /slow
  // ====================================================
  describe("GET /slow", () => {
    it("returns slow request list", async () => {
      const res = await request(app).get("/api/admin/performance/slow");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.count).toBe(2);
    });

    it("returns 500 when getSlowRequests throws", async () => {
      (performanceMonitor.getSlowRequests as jest.Mock).mockImplementation(() => {
        throw new Error("fail");
      });
      const res = await request(app).get("/api/admin/performance/slow");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // GET /queues
  // ====================================================
  describe("GET /queues", () => {
    it("returns queue status", async () => {
      const res = await request(app).get("/api/admin/performance/queues");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty("revenueSync");
      expect(res.body.data).toHaveProperty("dataExport");
    });

    it("returns 500 when queue status throws", async () => {
      (dataExportQueue.getStatus as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/admin/performance/queues");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // GET /queues/failed
  // ====================================================
  describe("GET /queues/failed", () => {
    it("returns diagnostics with default limit", async () => {
      const res = await request(app).get("/api/admin/performance/queues/failed");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty("revenueSync");
      expect(res.body.data).toHaveProperty("dataExport");
    });

    it("clamps limit to 1-100", async () => {
      const res = await request(app).get("/api/admin/performance/queues/failed?limit=200");
      expect(res.status).toBe(200);
    });

    // ZK：誤拼 limit 不再靜默用預設 20
    it("rejects unknown query keys with 400 (ZK)", async () => {
      const res = await request(app).get("/api/admin/performance/queues/failed?limt=5");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(revenueSyncQueue.getDiagnostics).not.toHaveBeenCalled();
    });

    it("returns 500 when diagnostics throws", async () => {
      (revenueSyncQueue.getDiagnostics as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).get("/api/admin/performance/queues/failed");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // POST /reset
  // ====================================================
  describe("POST /reset", () => {
    const origEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = origEnv;
    });

    it("resets metrics in non-production", async () => {
      process.env.NODE_ENV = "test";
      const res = await request(app).post("/api/admin/performance/reset");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(performanceMonitor.reset).toHaveBeenCalled();
      // WI（ARC-7）：舊 monitoring reset 的快取統計重置合併後不遺失
      expect(cacheManager.resetStats).toHaveBeenCalled();
    });

    // ZK：?dryRun=true / body 誤用回 400 且不重置（production 亦先 400）
    it("rejects dryRun misuse with 400 without resetting (ZK)", async () => {
      process.env.NODE_ENV = "test";
      (performanceMonitor.reset as jest.Mock).mockImplementation(() => undefined);
      const byQuery = await request(app).post("/api/admin/performance/reset?dryRun=true");
      expect(byQuery.status).toBe(400);
      expect(byQuery.body.code).toBe("VALIDATION_ERROR");
      const byBody = await request(app).post("/api/admin/performance/reset").send({ dryRun: true });
      expect(byBody.status).toBe(400);
      expect(performanceMonitor.reset).not.toHaveBeenCalled();
    });

    it("returns 403 in production", async () => {
      process.env.NODE_ENV = "production";
      const res = await request(app).post("/api/admin/performance/reset");
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
    });

    it("returns 500 when reset throws", async () => {
      process.env.NODE_ENV = "test";
      (performanceMonitor.reset as jest.Mock).mockImplementation(() => {
        throw new Error("fail");
      });
      const res = await request(app).post("/api/admin/performance/reset");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // GET /health
  // ====================================================
  describe("GET /health", () => {
    it("returns 200 healthy when avg < 500 and p95 < 1000", async () => {
      (performanceMonitor.getStats as jest.Mock).mockReturnValue({
        totalRequests: 100,
        averageResponseTime: 200,
        p95: 500,
        slowRequests: 2,
      });
      const res = await request(app).get("/api/admin/performance/health");
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("healthy");
    });

    it("returns 503 degraded when avg >= 500", async () => {
      (performanceMonitor.getStats as jest.Mock).mockReturnValue({
        totalRequests: 100,
        averageResponseTime: 600,
        p95: 500,
        slowRequests: 50,
      });
      const res = await request(app).get("/api/admin/performance/health");
      expect(res.status).toBe(503);
      expect(res.body.data.status).toBe("degraded");
    });

    it("calculates slowRequestsRatio as 0 when totalRequests = 0", async () => {
      (performanceMonitor.getStats as jest.Mock).mockReturnValue({
        totalRequests: 0,
        averageResponseTime: 50,
        p95: 100,
        slowRequests: 0,
      });
      const res = await request(app).get("/api/admin/performance/health");
      expect(res.status).toBe(200);
      expect(res.body.data.metrics.slowRequestsRatio).toBe(0);
    });

    it("returns 500 when getStats throws", async () => {
      (performanceMonitor.getStats as jest.Mock).mockImplementation(() => {
        throw new Error("fail");
      });
      const res = await request(app).get("/api/admin/performance/health");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });

    // WI（ARC-7）：記憶體判定併入 health，門檻走 MEMORY_*_MB（heapUsed）
    describe("memory thresholds", () => {
      const origWarn = process.env.MEMORY_WARNING_MB;
      const origCrit = process.env.MEMORY_CRITICAL_MB;
      afterEach(() => {
        if (origWarn === undefined) delete process.env.MEMORY_WARNING_MB;
        else process.env.MEMORY_WARNING_MB = origWarn;
        if (origCrit === undefined) delete process.env.MEMORY_CRITICAL_MB;
        else process.env.MEMORY_CRITICAL_MB = origCrit;
        jest.restoreAllMocks();
      });

      function mockMemory(heapMB: number, rssMB: number) {
        jest.spyOn(process, "memoryUsage").mockReturnValue({
          rss: rssMB * 1024 * 1024,
          heapTotal: 500 * 1024 * 1024,
          heapUsed: heapMB * 1024 * 1024,
          external: 0,
          arrayBuffers: 0,
        });
        (performanceMonitor.getStats as jest.Mock).mockReturnValue({
          totalRequests: 100,
          averageResponseTime: 100,
          p95: 200,
          slowRequests: 0,
        });
      }

      it("heap 達 critical 回 503 degraded（延遲正常也一樣）", async () => {
        process.env.MEMORY_WARNING_MB = "300";
        process.env.MEMORY_CRITICAL_MB = "400";
        mockMemory(450, 500);
        const res = await request(app).get("/api/admin/performance/health");
        expect(res.status).toBe(503);
        expect(res.body.data.memory.status).toBe("critical");
        expect(res.body.data.jobs).toBeDefined();
      });

      it("heap 達 warning 回 200 healthy 並標 memory.status=warning", async () => {
        process.env.MEMORY_WARNING_MB = "300";
        process.env.MEMORY_CRITICAL_MB = "400";
        mockMemory(350, 500);
        const res = await request(app).get("/api/admin/performance/health");
        expect(res.status).toBe(200);
        expect(res.body.data.memory.status).toBe("warning");
      });

      it("rss 高但 heap 正常回 200（舊 rss 門檻已廢）", async () => {
        process.env.MEMORY_WARNING_MB = "300";
        process.env.MEMORY_CRITICAL_MB = "400";
        mockMemory(100, 900);
        const res = await request(app).get("/api/admin/performance/health");
        expect(res.status).toBe(200);
        expect(res.body.data.memory.status).toBe("normal");
        expect(res.body.data.memory.rssMB).toBe(900);
      });
    });
  });

  // WI（ARC-7）：舊 /api/monitoring/* 只轉址到 admin performance
  describe("monitoring compat redirects", () => {
    it.each([
      ["/api/monitoring/performance", "/api/admin/performance/stats"],
      ["/api/monitoring/cache", "/api/admin/performance/stats"],
      ["/api/monitoring/memory", "/api/admin/performance/stats"],
      ["/api/monitoring/slow-requests", "/api/admin/performance/slow"],
      ["/api/monitoring/health", "/api/admin/performance/health"],
    ])("GET %s 302 -> %s", async (from, to) => {
      const res = await request(app).get(from);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(to);
    });

    it("POST /api/monitoring/reset 307 -> admin reset（保留 method）", async () => {
      const res = await request(app).post("/api/monitoring/reset");
      expect(res.status).toBe(307);
      expect(res.headers.location).toBe("/api/admin/performance/reset");
    });

    // ZK：307 轉址會丟 query，舊路徑須在轉址前先驗，?dryRun 不繞過
    it("POST /api/monitoring/reset?dryRun=true rejects 400 without redirect (ZK)", async () => {
      const res = await request(app).post("/api/monitoring/reset?dryRun=true");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.headers.location).toBeUndefined();
    });
  });
});
