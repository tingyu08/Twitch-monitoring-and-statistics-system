import { formatDateOrDash, formatLocalTime, formatMonthDay, parseDateOrNull } from "../format-date";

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

// 守衛放行壞日期字串，呈現層在此擋 Invalid Date
describe("parseDateOrNull / formatDateOrDash (ADJ)", () => {
  it("parses valid date and datetime strings", () => {
    expect(parseDateOrNull("2026-01-10")?.getTime()).toBe(Date.UTC(2026, 0, 10));
    expect(parseDateOrNull("2026-01-10T12:00:00.000Z")).not.toBeNull();
  });

  it("rejects bad strings, empty string and non-strings", () => {
    // new Date(null) 是 1970 假日期，非字串必須拒絕
    for (const bad of ["not-a-date", "", null, undefined, 0, {}, []]) {
      expect(parseDateOrNull(bad)).toBeNull();
      expect(formatDateOrDash(bad, "en-US", "UTC")).toBe("-");
    }
  });

  it("formats with the caller-provided time zone", () => {
    // 純日期是 UTC 午夜：UTC 顯示當天、UTC 以西少一天，
    // 明確傳 timeZone 驗證透傳，不依賴 jest 機器時區
    expect(formatDateOrDash("2026-01-10", "en-US", "UTC")).toBe("1/10/2026");
    expect(formatDateOrDash("2026-01-10", "en-US", "America/New_York")).toBe("1/9/2026");
  });
});

describe("formatLocalTime", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("formats a UTC timestamp in local time with minutes", () => {
    // 固定 UTC+8 驗證本地換算，不依賴 jest 機器時區；
    // 非整點輸入同時擋住只印整點的舊寫法
    jest.spyOn(Date.prototype, "getHours").mockImplementation(function (this: Date) {
      return (this.getUTCHours() + 8) % 24;
    });
    jest.spyOn(Date.prototype, "getMinutes").mockImplementation(function (this: Date) {
      return this.getUTCMinutes();
    });
    expect(formatLocalTime("2026-03-10T14:37:00.000Z")).toBe("22:37");
  });

  it("returns empty string for bad values", () => {
    for (const bad of ["not-a-date", "", null, undefined, 0, {}]) {
      expect(formatLocalTime(bad)).toBe("");
    }
  });
});
