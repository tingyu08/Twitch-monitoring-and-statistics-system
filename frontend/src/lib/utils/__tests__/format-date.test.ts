import { formatMonthDay } from "../format-date";

describe("formatMonthDay", () => {
  it("formats a UTC date string as M/D", () => {
    expect(formatMonthDay("2026-01-10")).toBe("1/10");
  });

  it("formats the last day of the year", () => {
    expect(formatMonthDay("2026-12-31")).toBe("12/31");
  });

  it("strips leading zeros", () => {
    expect(formatMonthDay("2026-02-05")).toBe("2/5");
  });

  it("accepts a full ISO string by its date prefix", () => {
    expect(formatMonthDay("2026-01-10T00:00:00.000Z")).toBe("1/10");
  });

  it("returns invalid input unchanged", () => {
    expect(formatMonthDay("not-a-date")).toBe("not-a-date");
    expect(formatMonthDay("")).toBe("");
  });

  it("returns empty string for non-string input", () => {
    expect(formatMonthDay(20260110 as unknown as string)).toBe("");
  });
});
