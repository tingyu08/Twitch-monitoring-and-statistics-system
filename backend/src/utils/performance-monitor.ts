/**
 * API Performance Monitoring Middleware
 *
 * 提供以下功能：
 * - 追蹤 API 請求執行時間
 * - 統計慢速請求（正式 > 2000ms、非正式 > 1000ms）
 * - 提供效能統計端點
 * - 定期彙總 log
 *
 *
 * - 環形視窗大小可由 PERF_METRICS_HISTORY_SIZE 設定（預設 1000，
 *   夾 10..10000），不再寫死 prod 100 筆。
 * - getStats 只加欄位不改形狀：視窗層錯誤率（errorRate 只算
 *   5xx，4xx 另列 clientErrorRequests）、statusClasses、
 *   requestsByPath 每列 errorCount/errorRate；cumulative 是自
 *   啟動/reset 起不隨視窗淘汰的彙總（含 since 時間戳）。
 *   totalRequests 維持「視窗內筆數」語意，累計看 cumulative。
 * - middleware 掛在 rate limit 與 JSON parser 之前（app.ts），
 *   429/400/413 也進統計；OPTIONS 預檢不計。finish 與 close
 *   都聽，客戶端中斷另計 aborted。
 * - 定期彙總 log（PERF_SUMMARY_LOG_INTERVAL_MS，0 停用），
 *   指標不只存在記憶體。
 */

import { Request, Response, NextFunction } from "express";
import { logger } from "./logger";
import { omitUndefined } from "./omit-undefined";
import { MEMORY_THRESHOLDS } from "./memory-thresholds";
import { getRequestId } from "./request-context";
import { getQueryStats } from "../db/query-metrics";
import { readEnv } from "../config/env-schema";

// 效能指標類型
interface PerformanceMetric {
  path: string;
  method: string;
  duration: number;
  statusCode: number;
  timestamp: Date;
  // 與 log 關聯用；舊呼叫端手造 metric 時可缺。
  requestId?: string;
  // 客戶端在回應完成前中斷（close 先於 finish）。
  aborted?: boolean;
}

interface PathStats {
  count: number;
  avgDuration: number;
  maxDuration: number;
  minDuration: number;
  errorCount: number;
  errorRate: number;
}

// 自啟動/reset 起的累計彙總，不隨環形視窗淘汰。
interface CumulativeStats {
  since: string;
  totalRequests: number;
  errorRequests: number;
  clientErrorRequests: number;
  abortedRequests: number;
  slowRequests: number;
  errorRate: number;
  avgDurationMs: number;
  maxDurationMs: number;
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
  // 視窗內錯誤彙總。errorRate 只算 5xx。
  errorRequests: number;
  clientErrorRequests: number;
  abortedRequests: number;
  errorRate: number;
  statusClasses: Record<"2xx" | "3xx" | "4xx" | "5xx" | "other", number>;
  windowCapacity: number;
  cumulative: CumulativeStats;
  requestsByPath: Record<string, PathStats>;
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

// env 值取整數並夾範圍；10.5 這類小數會讓環形游標寫壞陣列。
function resolveHistorySize(): number {
  const raw = Math.floor(readEnv("PERF_METRICS_HISTORY_SIZE"));
  if (!Number.isFinite(raw) || raw <= 0) {
    return 1000;
  }
  return Math.min(10000, Math.max(10, raw));
}

const DEFAULT_CONFIG = {
  slowThreshold: API_SLOW_THRESHOLD_MS, // 慢速請求閾值 (ms)
  maxMetricsHistory: resolveHistorySize(),
  enableLogging: false, // 關閉日誌輸出
  memoryWarningThresholdMB: MEMORY_THRESHOLDS.WARNING_MB, // 使用統一的記憶體閾值
  memoryCheckIntervalMs: 30000, // 每 30 秒檢查記憶體
};

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

class PerformanceMonitor {
  private metrics: PerformanceMetric[] = [];
  private config = DEFAULT_CONFIG;
  private writeCursor = 0;
  private cachedStatsCore: PerformanceStatsCore | null = null;
  private statsDirty = true;
  private cumulativeSince = new Date();
  private cumulative = {
    totalRequests: 0,
    errorRequests: 0,
    clientErrorRequests: 0,
    abortedRequests: 0,
    slowRequests: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
  };

  constructor(config?: Partial<typeof DEFAULT_CONFIG>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    // 明確傳入的視窗大小尊重呼叫端（測試用小視窗），只擋非法值。
    const size = Math.floor(this.config.maxMetricsHistory);
    this.config.maxMetricsHistory = Number.isFinite(size) && size >= 1 ? size : 1000;
  }

  /**
   * Express 中間件 - 追蹤請求執行時間
   */
  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      // CORS 預檢不是業務請求，計入會稀釋錯誤率與延遲分位數。
      if (req.method === "OPTIONS") {
        next();
        return;
      }
      const startTime = process.hrtime.bigint();
      const startDate = new Date();
      // 在入口捕捉 requestId，不要在 finish 時讀 ALS
      // （屆時 context 可能已切換）。
      const requestId = (req as Request & { requestId?: string }).requestId ?? getRequestId();
      const normalizedPath = normalizeRoutePath(req.originalUrl || req.path);

      let recorded = false;
      const record = (aborted: boolean) => {
        if (recorded) {
          return;
        }
        recorded = true;
        const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
        this.recordMetric(
          omitUndefined<PerformanceMetric>({
            path: normalizedPath,
            method: req.method,
            duration: Math.round(durationMs * 100) / 100,
            statusCode: res.statusCode,
            timestamp: startDate,
            requestId,
            aborted: aborted || undefined,
          })
        );
      };

      res.on("finish", () => record(false));
      // 客戶端中斷時 finish 不會觸發，close 補記 aborted，
      // 否則慢又被中斷的請求完全看不到。
      res.on("close", () => record(!res.writableEnded));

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

    this.cumulative.totalRequests += 1;
    this.cumulative.totalDurationMs += metric.duration;
    this.cumulative.maxDurationMs = Math.max(this.cumulative.maxDurationMs, metric.duration);
    if (metric.statusCode >= 500) {
      this.cumulative.errorRequests += 1;
    } else if (metric.statusCode >= 400) {
      this.cumulative.clientErrorRequests += 1;
    }
    if (metric.aborted) {
      this.cumulative.abortedRequests += 1;
    }
    if (metric.duration > this.config.slowThreshold) {
      this.cumulative.slowRequests += 1;
    }

    this.statsDirty = true;
    if (!this.config.enableLogging) {
      return;
    }

    const isSlow = metric.duration > this.config.slowThreshold;
    const logLevel = isSlow ? "warn" : "debug";
    const slowTag = isSlow ? " [SLOW]" : "";

    logger[logLevel](
      "PERFORMANCE",
      `${metric.method} ${metric.path} - ${metric.duration}ms - ${metric.statusCode}${slowTag}`
    );
  }

  private cumulativeStats(): CumulativeStats {
    const c = this.cumulative;
    return {
      since: this.cumulativeSince.toISOString(),
      totalRequests: c.totalRequests,
      errorRequests: c.errorRequests,
      clientErrorRequests: c.clientErrorRequests,
      abortedRequests: c.abortedRequests,
      slowRequests: c.slowRequests,
      errorRate: c.totalRequests > 0 ? round4(c.errorRequests / c.totalRequests) : 0,
      avgDurationMs:
        c.totalRequests > 0 ? Math.round((c.totalDurationMs / c.totalRequests) * 100) / 100 : 0,
      maxDurationMs: c.maxDurationMs,
    };
  }

  /**
   * 取得效能統計
   */
  getStats(): PerformanceStats {
    if (!this.statsDirty && this.cachedStatsCore) {
      return omitUndefined<PerformanceStats>({
        ...this.cachedStatsCore,
        memory: this.getMemorySnapshot(),
        dbQueries: getQueryStats() || undefined,
      });
    }

    const durations = this.metrics.map((m) => m.duration).sort((a, b) => a - b);
    const total = durations.length;

    const getPercentile = (p: number): number => {
      if (total === 0) {
        return 0;
      }
      const index = Math.ceil((p / 100) * total) - 1;
      return durations[Math.max(0, Math.min(index, total - 1))] ?? 0;
    };

    const requestsByPath: PerformanceStats["requestsByPath"] = {};
    const statusClasses: PerformanceStats["statusClasses"] = {
      "2xx": 0,
      "3xx": 0,
      "4xx": 0,
      "5xx": 0,
      other: 0,
    };
    let errorRequests = 0;
    let clientErrorRequests = 0;
    let abortedRequests = 0;
    for (const metric of this.metrics) {
      const key = `${metric.method} ${metric.path}`;
      if (!requestsByPath[key]) {
        requestsByPath[key] = {
          count: 0,
          avgDuration: 0,
          maxDuration: 0,
          minDuration: Infinity,
          errorCount: 0,
          errorRate: 0,
        };
      }
      const stats = requestsByPath[key];
      if (!stats) continue;
      stats.count++;
      stats.avgDuration = (stats.avgDuration * (stats.count - 1) + metric.duration) / stats.count;
      stats.maxDuration = Math.max(stats.maxDuration, metric.duration);
      stats.minDuration = Math.min(stats.minDuration, metric.duration);
      if (metric.statusCode >= 500) {
        stats.errorCount++;
        errorRequests++;
      } else if (metric.statusCode >= 400) {
        clientErrorRequests++;
      }
      if (metric.aborted) {
        abortedRequests++;
      }
      const statusClass = `${Math.floor(metric.statusCode / 100)}xx`;
      if (statusClass in statusClasses) {
        statusClasses[statusClass as keyof typeof statusClasses]++;
      } else {
        statusClasses.other++;
      }
    }

    for (const key of Object.keys(requestsByPath)) {
      const stats = requestsByPath[key];
      if (!stats) continue;
      if (stats.minDuration === Infinity) {
        stats.minDuration = 0;
      }
      stats.avgDuration = Math.round(stats.avgDuration * 100) / 100;
      stats.errorRate = stats.count > 0 ? round4(stats.errorCount / stats.count) : 0;
    }

    const slowRequests = this.metrics.filter((m) => m.duration > this.config.slowThreshold).length;

    const coreStats: PerformanceStatsCore = {
      totalRequests: total,
      averageResponseTime:
        total > 0 ? Math.round((durations.reduce((a, b) => a + b, 0) / total) * 100) / 100 : 0,
      slowRequests,
      fastRequests: total - slowRequests,
      p50: getPercentile(50),
      p95: getPercentile(95),
      p99: getPercentile(99),
      errorRequests,
      clientErrorRequests,
      abortedRequests,
      errorRate: total > 0 ? round4(errorRequests / total) : 0,
      statusClasses,
      windowCapacity: this.config.maxMetricsHistory,
      cumulative: this.cumulativeStats(),
      requestsByPath,
    };

    this.cachedStatsCore = coreStats;
    this.statsDirty = false;

    return omitUndefined<PerformanceStats>({
      ...coreStats,
      memory: this.getMemorySnapshot(),
      dbQueries: getQueryStats() || undefined,
    });
  }

  /**
   * 重置效能指標（視窗與 cumulative 一併清，since 重新起算）
   */
  reset(): void {
    this.metrics = [];
    this.writeCursor = 0;
    this.cachedStatsCore = null;
    this.statsDirty = true;
    this.cumulativeSince = new Date();
    this.cumulative = {
      totalRequests: 0,
      errorRequests: 0,
      clientErrorRequests: 0,
      abortedRequests: 0,
      slowRequests: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
  }

  /**
   * 取得原始指標 (用於測試)
   */
  getMetrics(): PerformanceMetric[] {
    return [...this.metrics];
  }

  /**
   * 取得慢速請求列表（環形緩衝繞圈後陣列不是時間序，
   * 依 timestamp 排序，消費端 slice(-50) 才真的是最近 50 筆）
   */
  getSlowRequests(): PerformanceMetric[] {
    return this.metrics
      .filter((m) => m.duration > this.config.slowThreshold)
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  }

  /**
   * 記憶體監控不在此啟動（由 memory-monitor.ts 統一處理）
   */
  private startMemoryMonitoring(): void {
    // 記憶體監控由 memory-monitor.ts 統一處理，避免重複監控器。
  }

  /**
   * 記憶體檢查不在此做（由 memory-monitor.ts 統一處理）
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

// 定期一行彙總 log，指標不只留記憶體。只在有新請求
// 時輸出；timer unref 不擋關機；重複呼叫只啟動一次。
let summaryTimer: NodeJS.Timeout | null = null;
let lastSummaryTotal = 0;

export function startPerformanceSummaryLogging(
  intervalMs: number = readEnv("PERF_SUMMARY_LOG_INTERVAL_MS")
): void {
  if (summaryTimer || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return;
  }
  summaryTimer = setInterval(() => {
    const stats = performanceMonitor.getStats();
    if (stats.cumulative.totalRequests === lastSummaryTotal) {
      return;
    }
    lastSummaryTotal = stats.cumulative.totalRequests;
    logger.info(
      "PERFORMANCE",
      `summary window=${stats.totalRequests}/${stats.windowCapacity} ` +
        `p50=${stats.p50}ms p95=${stats.p95}ms p99=${stats.p99}ms ` +
        `errorRate=${stats.errorRate} clientErrors=${stats.clientErrorRequests} ` +
        `aborted=${stats.abortedRequests} cumulativeRequests=${stats.cumulative.totalRequests} ` +
        `cumulativeErrorRate=${stats.cumulative.errorRate} since=${stats.cumulative.since}`
    );
  }, intervalMs);
  summaryTimer.unref?.();
}

// export 給 app.ts 全域錯誤處理器，log 只記正規化後的路徑。
export function normalizeRoutePath(path: string): string {
  const pathWithoutQuery = path.split("?")[0] ?? path;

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
export type { PerformanceMetric, PerformanceStats, MemorySnapshot, CumulativeStats };

// 導出類別本身 (用於測試或自訂配置)
export { PerformanceMonitor };
