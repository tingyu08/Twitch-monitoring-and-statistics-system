import {
  addUtcDays,
  isValidIsoDate,
  parseStatsDate,
  isSupportedStatsYear,
  startOfUtcDay,
  toUtcDateKey,
} from "../iso-date";

describe("iso-date（第 6 輪審查 EX）", () => {
  describe("isValidIsoDate", () => {
    it("accepts a real YYYY-MM-DD date", () => {
      expect(isValidIsoDate("2026-01-31")).toBe(true);
    });

    it("rejects overflow dates that do not round-trip", () => {
      expect(isValidIsoDate("2026-02-30")).toBe(false);
      expect(isValidIsoDate("2026-99-01")).toBe(false);
    });

    it("rejects datetimes and signed/expanded years", () => {
      expect(isValidIsoDate("2026-01-01T00:00:00Z")).toBe(false);
      expect(isValidIsoDate("-100000-01-01")).toBe(false);
      expect(isValidIsoDate("+010000-01-01")).toBe(false);
    });

    it("accepts year 0000 on format alone (range is parseStatsDate's job)", () => {
      expect(isValidIsoDate("0000-01-01")).toBe(true);
    });
  });

  describe("parseStatsDate", () => {
    it("parses an in-range date to UTC midnight", () => {
      expect(parseStatsDate("2026-01-01")?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });

    it("rejects years outside 2000-2100", () => {
      expect(parseStatsDate("0000-01-01")).toBeNull();
      expect(parseStatsDate("1999-12-31")).toBeNull();
      expect(parseStatsDate("9999-12-31")).toBeNull();
      expect(parseStatsDate("-271821-04-20")).toBeNull();
    });

    it("accepts the boundary years", () => {
      expect(parseStatsDate("2000-01-01")).not.toBeNull();
      expect(parseStatsDate("2100-12-31")).not.toBeNull();
    });
  });

  describe("isSupportedStatsYear", () => {
    it("checks the UTC year of a parsed date", () => {
      expect(isSupportedStatsYear(new Date("2026-06-01T00:00:00.000Z"))).toBe(true);
      expect(isSupportedStatsYear(new Date("-100000-01-01"))).toBe(false);
      expect(isSupportedStatsYear(new Date("9999-12-31T00:00:00.000Z"))).toBe(false);
      // AEN（#43 mutation 前置）：邊界年本身須接受，>= 改 > 的突變才殺得掉
      expect(isSupportedStatsYear(new Date("2000-01-01T00:00:00.000Z"))).toBe(true);
      expect(isSupportedStatsYear(new Date("2100-12-31T00:00:00.000Z"))).toBe(true);
      expect(isSupportedStatsYear(new Date("1999-12-31T00:00:00.000Z"))).toBe(false);
      expect(isSupportedStatsYear(new Date("2101-01-01T00:00:00.000Z"))).toBe(false);
    });
  });
  describe("UTC date key helpers", () => {
    it("toUtcDateKey uses the UTC calendar day", () => {
      expect(toUtcDateKey(new Date("2026-01-01T23:59:59.999Z"))).toBe("2026-01-01");
      expect(toUtcDateKey(new Date("2026-01-02T00:00:00.000Z"))).toBe("2026-01-02");
    });

    it("startOfUtcDay truncates to UTC midnight without mutating the input", () => {
      const input = new Date("2026-01-02T15:04:05.006Z");
      expect(startOfUtcDay(input).toISOString()).toBe("2026-01-02T00:00:00.000Z");
      expect(input.toISOString()).toBe("2026-01-02T15:04:05.006Z");
    });

    it("addUtcDays crosses month boundaries in UTC", () => {
      expect(addUtcDays(new Date("2026-01-31T12:00:00.000Z"), 1).toISOString()).toBe(
        "2026-02-01T12:00:00.000Z"
      );
      expect(addUtcDays(new Date("2026-03-01T00:00:00.000Z"), -1).toISOString()).toBe(
        "2026-02-28T00:00:00.000Z"
      );
    });
  });
});
