import { spyOnPrivate } from "../../../test-helpers/private-access";
import { MemoryMonitor, resolveHeapThresholdsMB } from "../memory-monitor";
import { cacheManager } from "../cache-manager";

jest.mock("../cache-manager", () => ({
  cacheManager: { clear: jest.fn(), clearLocal: jest.fn() },
}));

jest.mock("../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// 門檻改看 heapUsed；rss 固定 600MB 證明 RSS 不再觸發
function mockMemoryUsage(heapUsedMB: number) {
  return jest.spyOn(process, "memoryUsage").mockReturnValue({
    rss: 600 * 1024 * 1024,
    heapUsed: heapUsedMB * 1024 * 1024,
    heapTotal: Math.max(heapUsedMB, 100) * 1024 * 1024,
    external: 5 * 1024 * 1024,
    arrayBuffers: 0,
  });
}

describe("MemoryMonitor", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("start / stop", () => {
    it("should start monitoring and set interval", () => {
      const monitor = new MemoryMonitor(400, 480);
      mockMemoryUsage(100);
      monitor.start(5000);
      expect(monitor["monitorInterval"]).not.toBeNull();
      monitor.stop();
    });

    it("should not create duplicate interval on second start", () => {
      const monitor = new MemoryMonitor(400, 480);
      mockMemoryUsage(100);
      monitor.start(5000);
      const first = monitor["monitorInterval"];
      monitor.start(5000);
      expect(monitor["monitorInterval"]).toBe(first);
      monitor.stop();
    });

    it("should clear interval on stop", () => {
      const monitor = new MemoryMonitor(400, 480);
      mockMemoryUsage(100);
      monitor.start(5000);
      monitor.stop();
      expect(monitor["monitorInterval"]).toBeNull();
    });

    it("should not throw when stop() called without start", () => {
      const monitor = new MemoryMonitor(400, 480);
      expect(() => monitor.stop()).not.toThrow();
    });

    it("should call check() via setInterval", () => {
      const monitor = new MemoryMonitor(400, 480);
      mockMemoryUsage(100);
      const spy = jest.spyOn(monitor, "check");
      monitor.start(1000);
      jest.advanceTimersByTime(3000);
      expect(spy).toHaveBeenCalledTimes(3);
      monitor.stop();
    });
  });

  describe("check", () => {
    it("should return memory stats in MB", () => {
      mockMemoryUsage(200);
      const monitor = new MemoryMonitor(400, 480);
      const stats = monitor.check();
      expect(stats.rss).toBe(600);
      expect(stats.heapUsed).toBe(200);
    });

    it("should call handleWarning when heapUsed >= warningThresholdMB", () => {
      mockMemoryUsage(410);
      const monitor = new MemoryMonitor(400, 480);
      const spy = spyOnPrivate<MemoryMonitor["handleWarning"]>(monitor, "handleWarning");
      monitor.check();
      expect(spy).toHaveBeenCalled();
    });

    it("should call handleCritical when heapUsed >= criticalThresholdMB", () => {
      mockMemoryUsage(490);
      const monitor = new MemoryMonitor(400, 480);
      const spy = spyOnPrivate<MemoryMonitor["handleCritical"]>(monitor, "handleCritical");
      monitor.check();
      expect(spy).toHaveBeenCalled();
    });

    it("should not call warnings when heapUsed is below thresholds (even with high RSS)", () => {
      mockMemoryUsage(100);
      const monitor = new MemoryMonitor(400, 480);
      const warnSpy = spyOnPrivate<MemoryMonitor["handleWarning"]>(monitor, "handleWarning");
      const critSpy = spyOnPrivate<MemoryMonitor["handleCritical"]>(monitor, "handleCritical");
      monitor.check();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(critSpy).not.toHaveBeenCalled();
    });
  });

  describe("getStats", () => {
    it("should return formatted string", () => {
      mockMemoryUsage(200);
      const monitor = new MemoryMonitor(400, 480);
      const result = monitor.getStats();
      expect(result).toContain("200MB");
      expect(result).toContain("RSS: 600MB");
      expect(result).toContain("Heap Used");
    });
  });

  describe("handleWarning cooldown", () => {
    it("should not repeat warning within cooldown period", () => {
      mockMemoryUsage(450);
      const monitor = new MemoryMonitor(400, 480);
      const gcSpy = spyOnPrivate<MemoryMonitor["tryGC"]>(monitor, "tryGC");
      monitor.check();
      monitor.check(); // second call within 60s cooldown
      expect(gcSpy).toHaveBeenCalledTimes(1);
    });

    it("should warn again after cooldown expires", () => {
      mockMemoryUsage(450);
      const monitor = new MemoryMonitor(400, 480);
      const gcSpy = spyOnPrivate<MemoryMonitor["tryGC"]>(monitor, "tryGC");
      monitor.check();
      jest.advanceTimersByTime(61000);
      monitor.check();
      expect(gcSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("tryGC", () => {
    it("should call global.gc when available", () => {
      const originalGc = global.gc;
      const mockGc = jest.fn();
      global.gc = mockGc;
      mockMemoryUsage(100);

      const monitor = new MemoryMonitor(400, 480);
      monitor["tryGC"]();

      expect(mockGc).toHaveBeenCalled();
      global.gc = originalGc;
    });

    it("should not throw when global.gc is undefined", () => {
      const originalGc = global.gc;
      global.gc = undefined;

      const monitor = new MemoryMonitor(400, 480);
      expect(() => monitor["tryGC"]()).not.toThrow();

      global.gc = originalGc;
    });

    it("should not throw when global.gc throws", () => {
      const originalGc = global.gc;
      global.gc = () => {
        throw new Error("GC failed");
      };

      const monitor = new MemoryMonitor(400, 480);
      expect(() => monitor["tryGC"]()).not.toThrow();

      global.gc = originalGc;
    });
  });

  describe("isNearLimit / isOverLimit", () => {
    it("isNearLimit returns true when heapUsed >= warningThreshold", () => {
      mockMemoryUsage(401);
      const monitor = new MemoryMonitor(400, 480);
      expect(monitor.isNearLimit()).toBe(true);
    });

    it("isNearLimit returns false when heapUsed < warningThreshold", () => {
      mockMemoryUsage(100);
      const monitor = new MemoryMonitor(400, 480);
      expect(monitor.isNearLimit()).toBe(false);
    });

    it("isOverLimit returns true when heapUsed >= criticalThreshold", () => {
      mockMemoryUsage(481);
      const monitor = new MemoryMonitor(400, 480);
      expect(monitor.isOverLimit()).toBe(true);
    });

    it("isOverLimit returns false when heapUsed < criticalThreshold", () => {
      mockMemoryUsage(200);
      const monitor = new MemoryMonitor(400, 480);
      expect(monitor.isOverLimit()).toBe(false);
    });
  });

  describe("getCachedStats() - TTL caching", () => {
    it("should return cached stats within TTL", () => {
      const spy = jest.spyOn(process, "memoryUsage").mockReturnValue({
        rss: 100 * 1024 * 1024,
        heapUsed: 50 * 1024 * 1024,
        heapTotal: 100 * 1024 * 1024,
        external: 5 * 1024 * 1024,
        arrayBuffers: 0,
      });
      const monitor = new MemoryMonitor(400, 480);
      monitor.isNearLimit(); // first call populates cache
      monitor.isNearLimit(); // second call should use cache
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("should refresh stats after TTL expires", () => {
      const spy = jest.spyOn(process, "memoryUsage").mockReturnValue({
        rss: 100 * 1024 * 1024,
        heapUsed: 50 * 1024 * 1024,
        heapTotal: 100 * 1024 * 1024,
        external: 5 * 1024 * 1024,
        arrayBuffers: 0,
      });
      const monitor = new MemoryMonitor(400, 480);
      monitor.isNearLimit();
      jest.advanceTimersByTime(6000); // past 5s TTL
      monitor.isNearLimit();
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe("critical handling", () => {
    afterEach(() => {
      delete process.env.MEMORY_WARNING_MB;
      delete process.env.MEMORY_CRITICAL_MB;
      delete process.env.MEMORY_HEAP_WARNING_RATIO;
      delete process.env.MEMORY_HEAP_CRITICAL_RATIO;
    });

    it("requires consecutive critical checks before clearing", () => {
      mockMemoryUsage(490);
      const monitor = new MemoryMonitor(400, 480, {
        criticalConfirmChecks: 2,
        criticalCooldownMs: 60000,
      });
      const gcSpy = spyOnPrivate<MemoryMonitor["tryGC"]>(monitor, "tryGC");

      monitor.check();
      expect(gcSpy).not.toHaveBeenCalled();
      expect(cacheManager.clearLocal).not.toHaveBeenCalled();

      monitor.check();
      expect(gcSpy).toHaveBeenCalledTimes(1);
      expect(cacheManager.clearLocal).toHaveBeenCalledTimes(1);
    });

    it("resets confirmation when heap drops below critical", () => {
      const monitor = new MemoryMonitor(400, 480, {
        criticalConfirmChecks: 2,
        criticalCooldownMs: 60000,
      });
      mockMemoryUsage(490);
      monitor.check();
      mockMemoryUsage(100);
      monitor.check();
      mockMemoryUsage(490);
      monitor.check();
      expect(cacheManager.clearLocal).not.toHaveBeenCalled();
    });

    it("applies cooldown between critical actions", () => {
      mockMemoryUsage(490);
      const monitor = new MemoryMonitor(400, 480, {
        criticalConfirmChecks: 1,
        criticalCooldownMs: 60000,
      });

      monitor.check();
      monitor.check();
      monitor.check();
      expect(cacheManager.clearLocal).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(61000);
      monitor.check();
      expect(cacheManager.clearLocal).toHaveBeenCalledTimes(2);
    });

    it("never clears Redis (cacheManager.clear) under memory pressure", () => {
      mockMemoryUsage(490);
      const monitor = new MemoryMonitor(400, 480, { criticalConfirmChecks: 1 });
      monitor.check();
      expect(cacheManager.clearLocal).toHaveBeenCalled();
      expect(cacheManager.clear).not.toHaveBeenCalled();
    });

    it("derives thresholds from heap_size_limit by default", () => {
      expect(resolveHeapThresholdsMB(500)).toEqual({ warningMB: 400, criticalMB: 450 });
    });

    it("honors MEMORY_HEAP_*_RATIO env overrides", () => {
      process.env.MEMORY_HEAP_WARNING_RATIO = "0.5";
      process.env.MEMORY_HEAP_CRITICAL_RATIO = "0.6";
      expect(resolveHeapThresholdsMB(500)).toEqual({ warningMB: 250, criticalMB: 300 });
    });

    it("ignores invalid ratio env values", () => {
      process.env.MEMORY_HEAP_CRITICAL_RATIO = "1.5";
      expect(resolveHeapThresholdsMB(500).criticalMB).toBe(450);
    });
  });
});
