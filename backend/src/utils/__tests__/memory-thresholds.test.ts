/**
 * memory-thresholds.ts 單元測試
 *
 * 測試範圍：
 * - MEMORY_THRESHOLDS 常數讀取
 */

import {
  MEMORY_THRESHOLDS,
} from "../memory-thresholds";

describe("MEMORY_THRESHOLDS", () => {
  it("應有正確的預設常數值", () => {
    expect(MEMORY_THRESHOLDS.WARNING_MB).toBe(350);
    expect(MEMORY_THRESHOLDS.CRITICAL_MB).toBe(420);
    expect(MEMORY_THRESHOLDS.MAX_MB).toBe(450);
    expect(MEMORY_THRESHOLDS.GC_TRIGGER_MB).toBe(380);
  });

  it("WARNING_MB < GC_TRIGGER_MB < CRITICAL_MB < MAX_MB", () => {
    expect(MEMORY_THRESHOLDS.WARNING_MB).toBeLessThan(MEMORY_THRESHOLDS.GC_TRIGGER_MB);
    expect(MEMORY_THRESHOLDS.GC_TRIGGER_MB).toBeLessThan(MEMORY_THRESHOLDS.CRITICAL_MB);
    expect(MEMORY_THRESHOLDS.CRITICAL_MB).toBeLessThan(MEMORY_THRESHOLDS.MAX_MB);
  });
});

