/**
 * API Performance Monitoring Middleware
 *
 * 提供以下功能：
 * - 追蹤 API 請求執行時間
 * - 記錄慢速查詢 (> 200ms)
 * - 提供效能統計端點
 * - 環境感知的日誌輸出
 */

import { Request, Response, NextFunction } from "express";
import { logger } from "./logger";
import { MEMORY_THRESHOLDS } from "./memory-thresholds";
import { getQueryStats } from "../db/query-metrics";

// 效能指標類型
interface PerformanceMetric {
  path: string;
  method: string;
  duration: number;
  statusCode: number;
  timestamp: Date;
}

// 效能統計類型
interface PerformanceStats {
  totalRequests: number;
  averageResponseTime: number;
  slowRequests: number;
  fastRequests: number;
  p50: number;
  p95: number;
  p99: number;
  requestsByPath: Record<
    string,
    {
      count: number;
      avgDuration: number;
      maxDuration: number;
      minDuration: number;
    }
  >;
  memory?: MemorySnapshot; // 記憶體使用情況
  dbQueries?: {
    count: number;
    averageMs: number;
    p95Ms: number;
    maxMs: number;
  };
}

type PerformanceStatsCore = Omit<PerformanceStats, "memory" | "dbQueries">;

// 記憶體快照類型
interface MemorySnapshot {
  heapUsed: number;
  heapTotal: number;
  rss: number;
  external: number;
  timestamp: Date;
}

// 預設配置（依環境調整）
export const API_SLOW_THRESHOLD_MS = process.env.NODE_ENV === "production" ? 2000 : 1000;

const DEFAULT_CONFIG = {
  slowThreshold: API_SLOW_THRESHOLD_MS, // 慢速請求閾值 (ms)
  maxMetricsHistory: process.env.NODE_ENV === "production" ? 100 : 200, // 生產環境較省記憶體
  enableLogging: false, // 關閉日誌輸出
  memoryWarningThresholdMB: MEMORY_THRESHOLDS.WARNING_MB, // 使用統一的記憶體閾值
  memoryCheckIntervalMs: 30000, // 每 30 秒檢查記憶體
};

class PerformanceMonitor {
  private metrics: PerformanceMetric[] = [];
  private config = DEFAULT_CONFIG;
  private writeCursor = 0;
  private cachedStatsCore: PerformanceStatsCore | null = null;
  private statsDirty = true;

  constructor(config?: Partial<typeof DEFAULT_CONFIG>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Express 中間件 - 追蹤請求執行時間
   */
  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const startTime = process.hrtime.bigint();
      const startDate = new Date();

      const normalizedPath = normalizeRoutePath(req.originalUrl || req.path);

      // 在響應結束時記錄效能指標
      res.on("finish", () => {
        const endTime = process.hrtime.bigint();
        const durationNs = Number(endTime - startTime);
        const durationMs = durationNs / 1_000_000;

        const metric: PerformanceMetric = {
          path: normalizedPath,
          method: req.method,
          duration: Math.round(durationMs * 100) / 100, // 保留兩位小數
          statusCode: res.statusCode,
          timestamp: startDate,
        };

        this.recordMetric(metric);
      });

      next();
    };
  }

  /**
   * 記錄效能指標
   */
  private recordMetric(metric: PerformanceMetric): void {
    if (this.metrics.length < this.config.maxMetricsHistory) {
      this.metrics.push(metric);
    } else {
      this.metrics[this.writeCursor] = metric;
      this.writeCursor = (this.writeCursor + 1) % this.config.maxMetricsHistory;
    }

    if (!this.config.enableLogging) {
      this.statsDirty = true;
      return;
    }

    this.statsDirty = true;

    const isSlow = metric.duration > this.config.slowThreshold;
    const logLevel = isSlow ? "warn" : "debug";
    const slowTag = isSlow ? " [SLOW]" : "";

    logger[logLevel](
      "PERFORMANCE",
      `${metric.method} ${metric.path} - ${metric.duration}ms - ${metric.statusCode}${slowTag}`
    );
  }

  /**
   * 取得效能統計
   */
  getStats(): PerformanceStats {
    if (this.metrics.length === 0) {
      const emptyStats: PerformanceStatsCore = {
        totalRequests: 0,
        averageResponseTime: 0,
        slowRequests: 0,
        fastRequests: 0,
        p50: 0,
        p95: 0,
        p99: 0,
        requestsByPath: {},
      };
      this.cachedStatsCore = emptyStats;
      this.statsDirty = false;
      return {
        ...emptyStats,
        memory: this.getMemorySnapshot(),
        dbQueries: getQueryStats() || undefined,
      };
    }

    if (!this.statsDirty && this.cachedStatsCore) {
      return {
        ...this.cachedStatsCore,
        memory: this.getMemorySnapshot(),
        dbQueries: getQueryStats() || undefined,
      };
    }

    const durations = this.metrics.map((m) => m.duration).sort((a, b) => a - b);
    const total = durations.length;

    // 計算百分位數
    const getPercentile = (p: number): number => {
      const index = Math.ceil((p / 100) * total) - 1;
      return durations[Math.max(0, Math.min(index, total - 1))];
    };

    // 計算各路徑統計
    const requestsByPath: PerformanceStats["requestsByPath"] = {};
    for (const metric of this.metrics) {
      const key = `${metric.method} ${metric.path}`;
      if (!requestsByPath[key]) {
        requestsByPath[key] = {
          count: 0,
          avgDuration: 0,
          maxDuration: 0,
          minDuration: Infinity,
        };
      }
      const stats = requestsByPath[key];
      stats.count++;
      stats.avgDuration = (stats.avgDuration * (stats.count - 1) + metric.duration) / stats.count;
      stats.maxDuration = Math.max(stats.maxDuration, metric.duration);
      stats.minDuration = Math.min(stats.minDuration, metric.duration);
    }

    // 修正 minDuration 的 Infinity 值
    for (const key of Object.keys(requestsByPath)) {
      if (requestsByPath[key].minDuration === Infinity) {
        requestsByPath[key].minDuration = 0;
      }
      // 保留兩位小數
      requestsByPath[key].avgDuration = Math.round(requestsByPath[key].avgDuration * 100) / 100;
    }

    const slowRequests = this.metrics.filter((m) => m.duration > this.config.slowThreshold).length;

    const coreStats: PerformanceStatsCore = {
      totalRequests: total,
      averageResponseTime: Math.round((durations.reduce((a, b) => a + b, 0) / total) * 100) / 100,
      slowRequests,
      fastRequests: total - slowRequests,
      p50: getPercentile(50),
      p95: getPercentile(95),
      p99: getPercentile(99),
      requestsByPath,
    };

    this.cachedStatsCore = coreStats;
    this.statsDirty = false;

    return {
      ...coreStats,
      memory: this.getMemorySnapshot(), // 加入記憶體資訊
      dbQueries: getQueryStats() || undefined,
    };
  }

  /**
   * 重置效能指標
   */
  reset(): void {
    this.metrics = [];
    this.writeCursor = 0;
    this.cachedStatsCore = null;
    this.statsDirty = true;
  }

  /**
   * 取得原始指標 (用於測試)
   */
  getMetrics(): PerformanceMetric[] {
    return [...this.metrics];
  }

  /**
   * 取得慢速請求列表
   */
  getSlowRequests(): PerformanceMetric[] {
    return this.metrics.filter((m) => m.duration > this.config.slowThreshold);
  }

  /**
   * 啟動記憶體監控（針對 0.5GB RAM 環境）
   */
  private startMemoryMonitoring(): void {
    // 記憶體監控由 memory-monitor.ts 統一處理，避免重複監控器。
  }

  /**
   * 檢查記憶體使用並在必要時發出警告
   */
  private checkMemoryUsage(): void {
    // 記憶體監控由 memory-monitor.ts 統一處理，避免重複監控器。
  }

  /**
   * 獲取記憶體快照
   */
  getMemorySnapshot(): MemorySnapshot {
    const memUsage = process.memoryUsage();
    return {
      heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024), // MB
      heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
      rss: Math.round(memUsage.rss / 1024 / 1024),
      external: Math.round(memUsage.external / 1024 / 1024),
      timestamp: new Date(),
    };
  }

  /**
   * 停止監控（清理資源）
   */
  stop(): void {
    // no-op
  }
}

// 導出單例
export const performanceMonitor = new PerformanceMonitor();

// 第 6 輪審查 ER：export 給 app.ts 全域錯誤處理器，log 只記正規化後的路徑。
export function normalizeRoutePath(path: string): string {
  const pathWithoutQuery = path.split("?")[0];

  return pathWithoutQuery
    .replace(/\/[0-9]+(?=\/|$)/g, "/:id")
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, "/:id")
    .replace(
      /\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?=\/|$)/gi,
      "/:id"
    );
}

// 效能日誌輔助函數
export const performanceLogger = {
  debug: (message: string, ...args: unknown[]) => logger.debug("PERFORMANCE", message, ...args),
  info: (message: string, ...args: unknown[]) => logger.info("PERFORMANCE", message, ...args),
  warn: (message: string, ...args: unknown[]) => logger.warn("PERFORMANCE", message, ...args),
  error: (message: string, ...args: unknown[]) => logger.error("PERFORMANCE", message, ...args),
};

// 導出類型
export type { PerformanceMetric, PerformanceStats, MemorySnapshot };

// 導出類別本身 (用於測試或自訂配置)
export { PerformanceMonitor };

