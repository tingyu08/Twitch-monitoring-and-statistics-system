/**
 * Memory Thresholds Configuration
 *
 * 記憶體閾值常數的固定 MB 預設值。
 *
 * 注意：多數消費者預設不用這些固定值——memory-monitor 與 sync-videos
 * 未明確設定對應 env 時，改以 heap_size_limit 比例計算門檻（見各
 * 消費者註解）；只有明確設定 env、或直接讀取本常數的消費者才用到
 * 這裡的數字。改預設值前先確認目標消費者走哪條路。
 *
 * @module memory-thresholds
 */

import { readEnv } from "../config/env-schema";

// 環境變數覆蓋，或使用預設值（集中宣告於 env-schema；
// WARNING/CRITICAL/MAX 未設時 schema 回 undefined，預設在此套用，
// 保留 memory-monitor/sync-videos 的「有沒有設」判斷語意）
export const MEMORY_THRESHOLDS = {
  /**
   * 警告閾值固定 MB 預設。memory-monitor 只在明確設定
   * MEMORY_WARNING_MB 時使用，否則用 heap 比例門檻；達 warning
   * 門檻時觸發 GC（冷卻期內不重複）。
   */
  WARNING_MB: readEnv("MEMORY_WARNING_MB") ?? 350,

  /**
   * 危險閾值固定 MB 預設。memory-monitor 只在明確設定
   * MEMORY_CRITICAL_MB 時使用，否則用 heap 比例門檻（達門檻連續
   * 確認後清本機快取並 GC）；jobs 啟動守衛直接讀本常數，未設 env
   * 時即用此預設值。
   */
  CRITICAL_MB: readEnv("MEMORY_CRITICAL_MB") ?? 420,

  /**
   * 最大閾值固定 MB 預設。sync-videos 只在明確設定 MEMORY_MAX_MB
   * 時使用，否則用 heap 比例的 warning 門檻；超過先 GC，仍超過
   * 就跳過該批次。
   */
  MAX_MB: readEnv("MEMORY_MAX_MB") ?? 450,

  /**
   * GC 觸發閾值設定值（目前無消費者讀取；GC 由 memory-monitor 的 warning 門檻觸發，預設為 heap 比例）
   */
  GC_TRIGGER_MB: readEnv("MEMORY_GC_TRIGGER_MB"),
} as const;

// 移除未使用的 isMemorySafe/isMemoryCritical/
// shouldStopNewTasks/getCurrentMemoryMB。
