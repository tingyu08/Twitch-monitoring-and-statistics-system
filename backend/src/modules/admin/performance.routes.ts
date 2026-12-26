/**
 * API Performance Monitoring Routes
 *
 * 提供以下功能：
 * - GET /api/admin/performance/stats - 取得效能統計
 * - GET /api/admin/performance/slow - 取得慢速請求
 * - POST /api/admin/performance/reset - 重置效能指標
 *
 * WI（ARC-7）：原 routes/monitoring.routes.ts（/api/monitoring/*）與本檔
 * 是兩套監控、門檻不同（rss 350/400 vs 延遲 avg/p95）。現併入本檔為
 * 唯一實作；舊路徑由 monitoringCompatRoutes 轉址至此（app.ts 仍以
 * ENABLE_MONITORING 門控舊掛載點），回應形狀統一 { success, data }。
 */

import { Router, Request, Response } from "express";
import {
  performanceMonitor,
  performanceLogger,
  API_SLOW_THRESHOLD_MS,
} from "../../utils/performance-monitor";
import { cacheManager } from "../../utils/cache-manager";
import { revenueSyncQueue } from "../../utils/revenue-sync-queue";
import { dataExportQueue } from "../../utils/data-export-queue";
import { getRedisCircuitBreakerStats } from "../../utils/redis-client";
import { getJobCircuitBreakerSnapshot } from "../../utils/job-circuit-breaker";
import { resolveHeapThresholdsMB } from "../../utils/memory-monitor";
import { validateRequest } from "../../middlewares/validate.middleware";
import { failedQueuesSchema, resetPerformanceSchema } from "./performance.schema";

const router = Router();

/**
 * GET /api/admin/performance/stats
 * 取得 API 效能統計（含快取統計）
 */
// AES（rescore-2 #65）：佇列統計（Redis）失敗只降級該欄位，不整支 500。
// getStatus 型別永不回 null，null+unavailable+alert 明確標示不可用。
function queueAlerts(
  label: string,
  queue: { oldestWaitingMs?: number; oldestActiveMs?: number; failedRatioPercent?: number } | null,
  waitingMs: number,
  activeMs: number,
  failedRatio: number
): string[] {
  if (!queue) return [`${label} queue stats unavailable`];
  const alerts: string[] = [];
  if ((queue.oldestWaitingMs || 0) > waitingMs) {
    alerts.push(`${label} queue waiting oldest > ${waitingMs / 1000}s`);
  }
  // ZF：active 年齡告警。revenue 單 job 上限約 120 秒（sync 60 +
  // 清快取/prewarm 60），180 秒=1.5 倍；export concurrency 1 且無總
  // 逾時，30 分鐘先告警（無人排隊時 waiting 不響）。
  if ((queue.oldestActiveMs || 0) > activeMs) {
    alerts.push(`${label} queue active oldest > ${activeMs / 1000}s`);
  }
  if ((queue.failedRatioPercent || 0) > failedRatio) {
    alerts.push(`${label} queue failed ratio > ${failedRatio}%`);
  }
  return alerts;
}

router.get("/stats", async (_req: Request, res: Response) => {
  try {
    const stats = performanceMonitor.getStats();
    const cacheStats = cacheManager.getStats();
    const memUsage = process.memoryUsage();

    const [revenueResult, exportResult] = await Promise.allSettled([
      revenueSyncQueue.getStatus(),
      dataExportQueue.getStatus(),
    ]);
    const revenueQueue = revenueResult.status === "fulfilled" ? revenueResult.value : null;
    const exportQueue = exportResult.status === "fulfilled" ? exportResult.value : null;
    const unavailable: string[] = [];
    if (revenueResult.status === "rejected") {
      unavailable.push("revenueSync");
      performanceLogger.error("Failed to get revenue queue stats", revenueResult.reason);
    }
    if (exportResult.status === "rejected") {
      unavailable.push("dataExport");
      performanceLogger.error("Failed to get export queue stats", exportResult.reason);
    }
    const alerts = [
      ...queueAlerts("Revenue", revenueQueue, 120000, 180000, 5),
      ...queueAlerts("Export", exportQueue, 300000, 1800000, 10),
    ];
    if (alerts.length > 0) {
      performanceLogger.warn(`Queue alerts: ${alerts.join("; ")}`);
    }
    performanceLogger.info(`Performance stats requested: ${stats.totalRequests} total requests`);
    res.json({
      success: true,
      data: {
        api: {
          ...stats,
          slowThreshold: API_SLOW_THRESHOLD_MS,
        },
        cache: cacheStats,
        memory: {
          heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
          heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
          rss: Math.round(memUsage.rss / 1024 / 1024),
          external: Math.round(memUsage.external / 1024 / 1024),
          // WI：併入舊 /api/monitoring/memory 的 arrayBuffers 與門檻
          // （舊寫死 totalRAM 512/warning 350 已廢，門檻統一解析）
          arrayBuffers: Math.round(memUsage.arrayBuffers / 1024 / 1024),
          thresholds: resolveHeapThresholdsMB(),
          unit: "MB",
        },
        queues: {
          revenueSync: revenueQueue,
          dataExport: exportQueue,
        },
        // AES：Redis 斷線時標示哪些佇列統計不可用，其餘照回
        unavailable,
        redis: {
          circuitBreaker: getRedisCircuitBreakerStats(),
        },
        jobs: {
          circuitBreaker: getJobCircuitBreakerSnapshot(),
        },
        alerts,
        system: {
          uptime: Math.floor(process.uptime()),
          nodeVersion: process.version,
          platform: process.platform,
        },
        collectedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    performanceLogger.error("Failed to get performance stats", error);
    res.status(500).json({
      success: false,
      error: "Failed to retrieve performance statistics",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * GET /api/admin/performance/slow
 * 取得慢速請求列表
 */
router.get("/slow", (_req: Request, res: Response) => {
  try {
    const slowRequests = performanceMonitor.getSlowRequests();
    performanceLogger.info(`Slow requests requested: ${slowRequests.length} slow requests found`);
    res.json({
      success: true,
      data: {
        count: slowRequests.length,
        threshold: API_SLOW_THRESHOLD_MS,
        requests: slowRequests.slice(-50), // 最近 50 個慢速請求
      },
    });
  } catch (error) {
    performanceLogger.error("Failed to get slow requests", error);
    res.status(500).json({
      success: false,
      error: "Failed to retrieve slow requests",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * GET /api/admin/performance/queues
 * 取得佇列狀態
 */
router.get("/queues", async (_req: Request, res: Response) => {
  try {
    const [revenueQueue, exportQueue] = await Promise.all([
      revenueSyncQueue.getStatus(),
      dataExportQueue.getStatus(),
    ]);

    res.json({
      success: true,
      data: {
        revenueSync: revenueQueue,
        dataExport: exportQueue,
        collectedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    performanceLogger.error("Failed to get queue status", error);
    res.status(500).json({
      success: false,
      error: "Failed to retrieve queue status",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * GET /api/admin/performance/queues/failed
 * 取得近期失敗佇列任務
 */
router.get(
  "/queues/failed",
  validateRequest(failedQueuesSchema),
  async (req: Request, res: Response) => {
    try {
      const limit = Math.max(1, Math.min(100, Math.floor(Number(req.query.limit)) || 20)); // JR：小數 limit 讓 BullMQ ZRANGE 500
      const [revenue, exportJobs] = await Promise.all([
        revenueSyncQueue.getDiagnostics(limit),
        dataExportQueue.getDiagnostics(limit),
      ]);

      res.json({
        success: true,
        data: {
          revenueSync: revenue,
          dataExport: exportJobs,
          collectedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      performanceLogger.error("Failed to get failed queue jobs", error);
      res.status(500).json({
        success: false,
        error: "Failed to retrieve failed queue jobs",
        code: "INTERNAL_ERROR",
      });
    }
  }
);

/**
 * POST /api/admin/performance/reset
 * 重置效能指標 (僅限開發環境)
 */
router.post("/reset", validateRequest(resetPerformanceSchema), (_req: Request, res: Response) => {
  if (process.env.NODE_ENV === "production") {
    res.status(403).json({
      success: false,
      error: "Reset is not allowed in production environment",
      code: "FORBIDDEN",
    });
    return;
  }

  try {
    performanceMonitor.reset();
    // WI：舊 /api/monitoring/reset 還會清快取統計，合併時補上不遺失
    cacheManager.resetStats();
    performanceLogger.info("Performance metrics reset");
    res.json({
      success: true,
      message: "Performance metrics have been reset",
    });
  } catch (error) {
    performanceLogger.error("Failed to reset performance metrics", error);
    res.status(500).json({
      success: false,
      error: "Failed to reset performance metrics",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * GET /api/admin/performance/health
 * 效能健康檢查
 */
router.get("/health", (_req: Request, res: Response) => {
  try {
    const stats = performanceMonitor.getStats();
    const latencyHealthy = stats.averageResponseTime < 500 && stats.p95 < 1000;

    // WI（ARC-7）：併入舊 /api/monitoring/health 的記憶體判定，門檻統一
    // 走 resolveHeapThresholdsMB（heapUsed）。舊 rss 350/400 門檻廢棄：
    // heap 上限 460MB 時 rss 超過 400 屬正常，rss 只列資訊不影響判定。
    // 不用 memoryMonitor.isOverLimit()——它會觸發 check() 清快取/強制
    // GC，GET 不該有副作用。
    const memUsage = process.memoryUsage();
    const heapUsedMB = memUsage.heapUsed / 1024 / 1024;
    const heapThresholds = resolveHeapThresholdsMB();
    const memoryStatus =
      heapUsedMB >= heapThresholds.criticalMB
        ? "critical"
        : heapUsedMB >= heapThresholds.warningMB
          ? "warning"
          : "normal";
    const isHealthy = latencyHealthy && memoryStatus !== "critical";

    res.status(isHealthy ? 200 : 503).json({
      success: true,
      data: {
        status: isHealthy ? "healthy" : "degraded",
        metrics: {
          averageResponseTime: stats.averageResponseTime,
          p95: stats.p95,
          slowRequestsRatio:
            stats.totalRequests > 0
              ? Math.round((stats.slowRequests / stats.totalRequests) * 100)
              : 0,
        },
        thresholds: {
          averageResponseTime: 500,
          p95: 1000,
        },
        memory: {
          status: memoryStatus,
          heapUsedMB: Math.round(heapUsedMB),
          rssMB: Math.round(memUsage.rss / 1024 / 1024),
          thresholds: heapThresholds,
        },
        jobs: {
          circuitBreaker: getJobCircuitBreakerSnapshot(),
        },
        checkedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    performanceLogger.error("Health check failed", error);
    res.status(500).json({
      success: false,
      error: "Health check failed",
      code: "INTERNAL_ERROR",
    });
  }
});

export const performanceRoutes = router;

/**
 * 舊 /api/monitoring/* 相容轉址（WI/ARC-7）：實作已併入上方 admin
 * performance，舊路徑只轉址不保留第二套判定/形狀。GET 用 302、
 * POST reset 用 307（保留 method/body）。掛載與 ENABLE_MONITORING
 * 門控在 app.ts；轉址目標同為 admin 保護。
 */
const monitoringCompatRouter = Router();

monitoringCompatRouter.get("/performance", (_req: Request, res: Response) => {
  res.redirect(302, "/api/admin/performance/stats");
});
monitoringCompatRouter.get("/cache", (_req: Request, res: Response) => {
  res.redirect(302, "/api/admin/performance/stats");
});
monitoringCompatRouter.get("/memory", (_req: Request, res: Response) => {
  res.redirect(302, "/api/admin/performance/stats");
});
monitoringCompatRouter.get("/slow-requests", (_req: Request, res: Response) => {
  res.redirect(302, "/api/admin/performance/slow");
});
monitoringCompatRouter.get("/health", (_req: Request, res: Response) => {
  res.redirect(302, "/api/admin/performance/health");
});
monitoringCompatRouter.post(
  "/reset",
  validateRequest(resetPerformanceSchema),
  (_req: Request, res: Response) => {
    res.redirect(307, "/api/admin/performance/reset");
  }
);

export const monitoringCompatRoutes = monitoringCompatRouter;
