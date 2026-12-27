import { rangeCutoffDate, resolveRangeDays } from "../streamer.helpers";

describe("streamer.helpers", () => {
  describe("resolveRangeDays", () => {
    it("maps known ranges to their day counts", () => {
      expect(resolveRangeDays("7d")).toBe(7);
      expect(resolveRangeDays("90d")).toBe(90);
    });

    it("defaults to 30 days for 30d and any unknown range", () => {
      expect(resolveRangeDays("30d")).toBe(30);
      expect(resolveRangeDays("")).toBe(30);
      expect(resolveRangeDays("1y")).toBe(30);
    });
  });

  describe("rangeCutoffDate", () => {
    it("returns UTC midnight days-1 days before today, so the window includes today", () => {
      const now = new Date("2026-01-15T12:34:56.789Z");
      expect(rangeCutoffDate(now, 7).toISOString()).toBe("2026-01-09T00:00:00.000Z");
      expect(rangeCutoffDate(now, 30).toISOString()).toBe("2025-12-17T00:00:00.000Z");
      expect(rangeCutoffDate(now, 90).toISOString()).toBe("2025-10-18T00:00:00.000Z");
    });

    it("returns today at UTC midnight for a single-day window", () => {
      const now = new Date("2026-02-01T23:59:59.999Z");
      expect(rangeCutoffDate(now, 1).toISOString()).toBe("2026-02-01T00:00:00.000Z");
    });

    it("crosses month and year boundaries", () => {
      const now = new Date("2026-01-01T00:00:00.000Z");
      expect(rangeCutoffDate(now, 7).toISOString()).toBe("2025-12-26T00:00:00.000Z");
    });
  });
});
