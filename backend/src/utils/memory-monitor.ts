/**
 * 記憶體監控器
 *
 * 此工具提供：
 * - 定期記憶體監控
 * - 記憶體超限警告
 * - 自動觸發 GC（如果可用）
 *
 * 第 6 輪審查 BZ：判斷改用 heapUsed 對照 V8 heap_size_limit（由 --max-old-space-size
 * 決定），不再用 RSS 對照 Zeabur 512MB 時代的固定門檻；critical 需連續確認且有冷卻，
 * 壓力時只清本機 L1 快取，不刪 Redis L2。
 */

import v8 from "v8";

import { cacheManager } from "./cache-manager";
import { logger } from "./logger";
import { MEMORY_THRESHOLDS } from "./memory-thresholds";

const DEFAULT_HEAP_WARNING_RATIO = 0.8;
const DEFAULT_HEAP_CRITICAL_RATIO = 0.9;
const DEFAULT_CRITICAL_CONFIRM_CHECKS = 2;
const DEFAULT_CRITICAL_COOLDOWN_MS = 5 * 60 * 1000;

function readPositiveNumberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readRatioEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : fallback;
}

/**
 * 第 6 輪審查 BZ：解析 heapUsed 門檻（MB）。
 * - 明確設定 MEMORY_WARNING_MB / MEMORY_CRITICAL_MB 時沿用（視為 heapUsed MB）。
 * - 否則以 heap_size_limit × MEMORY_HEAP_WARNING_RATIO / MEMORY_HEAP_CRITICAL_RATIO
 *   （預設 0.8 / 0.9）計算，確保與 --max-old-space-size 一致。
 */
export function resolveHeapThresholdsMB(
  heapLimitMB: number = v8.getHeapStatistics().heap_size_limit / 1024 / 1024
): { warningMB: number; criticalMB: number } {
  const warningMB = process.env.MEMORY_WARNING_MB
    ? MEMORY_THRESHOLDS.WARNING_MB
    : Math.round(
        heapLimitMB * readRatioEnv("MEMORY_HEAP_WARNING_RATIO", DEFAULT_HEAP_WARNING_RATIO)
      );
  const criticalMB = process.env.MEMORY_CRITICAL_MB
    ? MEMORY_THRESHOLDS.CRITICAL_MB
    : Math.round(
        heapLimitMB * readRatioEnv("MEMORY_HEAP_CRITICAL_RATIO", DEFAULT_HEAP_CRITICAL_RATIO)
      );
  return { warningMB, criticalMB };
}

export interface MemoryMonitorOptions {
  /** critical 需連續幾次 check 都超標才執行清理 */
  criticalConfirmChecks?: number;
  /** critical 清理後的冷卻時間（ms） */
  criticalCooldownMs?: number;
}

interface MemoryStats {
  heapUsed: number;
  heapTotal: number;
  rss: number;
  external: number;
}

export class MemoryMonitor {
  private monitorInterval: NodeJS.Timeout | null = null;
  private warningThresholdMB: number;
  private criticalThresholdMB: number;
  private lastWarningTime: number = 0;
  private warningCooldownMs: number = 60000; // 1 分鐘內不重複警告
  private cachedStats: MemoryStats | null = null;
  private lastCachedAt = 0;
  private readonly CACHE_TTL_MS = 5000;
  private readonly criticalConfirmChecks: number;
  private readonly criticalCooldownMs: number;
  private consecutiveCriticalChecks = 0;
  private lastCriticalActionTime = 0;

  constructor(
    warningThresholdMB: number = 400,
    criticalThresholdMB: number = 480,
    options: MemoryMonitorOptions = {}
  ) {
    this.warningThresholdMB = warningThresholdMB;
    this.criticalThresholdMB = criticalThresholdMB;
    this.criticalConfirmChecks = Math.max(
      1,
      Math.floor(options.criticalConfirmChecks ?? DEFAULT_CRITICAL_CONFIRM_CHECKS)
    );
    this.criticalCooldownMs = Math.max(
      0,
      options.criticalCooldownMs ?? DEFAULT_CRITICAL_COOLDOWN_MS
    );
  }

  /**
   * 啟動定期監控
   */
  start(intervalMs: number = 30000): void {
    if (this.monitorInterval) {
      return;
    }

    this.monitorInterval = setInterval(() => {
      this.check();
    }, intervalMs);

    // Don't prevent Node.js from exiting
    if (this.monitorInterval.unref) {
      this.monitorInterval.unref();
    }
  }

  /**
   * 停止監控
   */
  stop(): void {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }
  }

  /**
   * 檢查當前記憶體使用量
   */
  check(): MemoryStats {
    const usage = process.memoryUsage();
    const stats = {
      heapUsed: Math.round(usage.heapUsed / 1024 / 1024),
      heapTotal: Math.round(usage.heapTotal / 1024 / 1024),
      rss: Math.round(usage.rss / 1024 / 1024),
      external: Math.round(usage.external / 1024 / 1024),
    };

    // 第 6 輪審查 BZ：以 heapUsed 判斷（RSS 含 native/external，與 V8 heap 上限無關）
    if (stats.heapUsed >= this.criticalThresholdMB) {
      this.handleCritical(stats);
    } else {
      this.consecutiveCriticalChecks = 0;
      if (stats.heapUsed >= this.warningThresholdMB) {
        this.handleWarning(stats);
      }
    }

    return stats;
  }

  /**
   * 獲取當前記憶體統計（格式化）
   */
  getStats(): string {
    const stats = this.check();
    return (
      `Heap Used: ${stats.heapUsed}MB / ${stats.heapTotal}MB, ` +
      `RSS: ${stats.rss}MB, External: ${stats.external}MB`
    );
  }

  /**
   * 處理記憶體警告
   */
  private handleWarning(_stats: MemoryStats): void {
    const now = Date.now();

    // 冷卻時間內不重複警告
    if (now - this.lastWarningTime < this.warningCooldownMs) {
      return;
    }

    this.lastWarningTime = now;

    // 嘗試觸發 GC
    this.tryGC();
  }

  /**
   * 處理記憶體危險
   */
  private handleCritical(stats: MemoryStats): void {
    // 第 6 輪審查 BZ：連續確認 + 冷卻，避免單次尖峰或持續高水位時每輪都清快取 + 強制 GC
    this.consecutiveCriticalChecks++;
    if (this.consecutiveCriticalChecks < this.criticalConfirmChecks) {
      return;
    }

    const now = Date.now();
    if (
      this.lastCriticalActionTime > 0 &&
      now - this.lastCriticalActionTime < this.criticalCooldownMs
    ) {
      return;
    }
    this.lastCriticalActionTime = now;
    this.consecutiveCriticalChecks = 0;

    logger.warn(
      "MemoryMonitor",
      `Heap 使用量達危險門檻 (${stats.heapUsed}MB >= ${this.criticalThresholdMB}MB, ` +
        `RSS ${stats.rss}MB)，清除本機快取並觸發 GC`
    );

    // 先釋放本機快取參照，GC 才回收得到
    this.clearCaches();
    this.tryGC();
  }

  /**
   * 清空本機快取以釋放記憶體
   * 第 6 輪審查 BZ：只清本機 L1，不刪 Redis L2（刪 Redis 不省本機 heap）
   */
  private clearCaches(): void {
    try {
      cacheManager.clearLocal();
    } catch (err) {
      logger.warn("MemoryMonitor", "清除本機快取失敗", err);
    }
  }

  /**
   * 嘗試觸發 GC
   */
  private tryGC(): void {
    if (global.gc) {
      try {
        global.gc();

        // GC 後再次檢查
        setTimeout(() => {
          this.check();
        }, 1000);
      } catch {
      }
    }
  }

  private getCachedStats(): MemoryStats {
    const now = Date.now();
    if (!this.cachedStats || now - this.lastCachedAt > this.CACHE_TTL_MS) {
      this.cachedStats = this.check();
      this.lastCachedAt = now;
    }
    return this.cachedStats;
  }

  /**
   * 檢查是否接近記憶體限制
   */
  isNearLimit(): boolean {
    return this.getCachedStats().heapUsed >= this.warningThresholdMB;
  }

  /**
   * 檢查是否超過記憶體限制
   */
  isOverLimit(): boolean {
    return this.getCachedStats().heapUsed >= this.criticalThresholdMB;
  }
}

// 第 6 輪審查 BZ：門檻對齊 V8 heap 上限（可用 MEMORY_* env 覆寫）
const singletonThresholds = resolveHeapThresholdsMB();
export const memoryMonitor = new MemoryMonitor(
  singletonThresholds.warningMB,
  singletonThresholds.criticalMB,
  {
    criticalConfirmChecks: readPositiveNumberEnv(
      "MEMORY_CRITICAL_CONFIRM_CHECKS",
      DEFAULT_CRITICAL_CONFIRM_CHECKS
    ),
    criticalCooldownMs: readPositiveNumberEnv(
      "MEMORY_CRITICAL_COOLDOWN_MS",
      DEFAULT_CRITICAL_COOLDOWN_MS
    ),
  }
);

// 自動啟動監控（生產環境）
if (process.env.NODE_ENV === "production") {
  memoryMonitor.start(15000); // 從 30 秒縮短到 15 秒，更頻繁檢查
}
