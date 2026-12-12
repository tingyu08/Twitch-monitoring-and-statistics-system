/**
 * Memory Thresholds Configuration
 *
 * 統一的記憶體閾值常數，針對 Zeabur 免費層的 512MB RAM 限制進行優化。
 * 所有記憶體相關的監控和保護機制應使用這些統一的閾值，確保一致性。
 *
 * @module memory-thresholds
 *
 * @example
 * ```typescript
 * import { MEMORY_THRESHOLDS, isMemorySafe, isMemoryCritical } from './memory-thresholds';
 *
 * // 檢查記憶體狀態
 * if (isMemoryCritical()) {
 *   // 清理快取或停止非必要操作
 * }
 *
 * // 使用閾值常數
 * if (currentMemoryMB > MEMORY_THRESHOLDS.WARNING_MB) {
 *   logger.warn('Memory usage is high');
 * }
 * ```
 */

// 環境變數覆蓋，或使用預設值
export const MEMORY_THRESHOLDS = {
  /**
   * 警告閾值 (MB) - 約 50% RAM
   * 達到此閾值時觸發 GC 和警告日誌
   */
  WARNING_MB: parseInt(process.env.MEMORY_WARNING_MB || "350"),

  /**
   * 危險閾值 (MB) - 約 70% RAM
   * 達到此閾值時強制清理快取
   */
  CRITICAL_MB: parseInt(process.env.MEMORY_CRITICAL_MB || "420"),

  /**
   * 最大閾值 (MB) - 約 80% RAM
   * 達到此閾值時應該停止新任務
   */
  MAX_MB: parseInt(process.env.MEMORY_MAX_MB || "450"),

  /**
   * GC 觸發閾值 (MB)
   * 記憶體超過此值時自動觸發 GC
   */
  GC_TRIGGER_MB: parseInt(process.env.MEMORY_GC_TRIGGER_MB || "380"),
} as const;


// 第 6 輪審查 IE：移除未使用的 isMemorySafe/isMemoryCritical/
// shouldStopNewTasks/getCurrentMemoryMB。
