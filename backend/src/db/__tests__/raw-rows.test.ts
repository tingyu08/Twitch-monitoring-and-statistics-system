import { Prisma } from "@prisma/client";
import { z } from "zod";

import {
  parseRawRows,
  rawAggregateNumber,
  rawBigIntToNumber,
  RawRowValidationError,
} from "../raw-rows";

describe("parseRawRows", () => {
  it("形狀相符回傳解析後列", () => {
    const rows = parseRawRows("test", z.object({ id: z.string() }), [{ id: "a" }]);
    expect(rows).toEqual([{ id: "a" }]);
  });

  it("形狀不符丟帶標籤與路徑、不帶值的錯誤", () => {
    let caught: unknown;
    try {
      parseRawRows("my-query", z.object({ count: z.number() }), [{ count: "secret-value" }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RawRowValidationError);
    const err = caught as RawRowValidationError;
    expect(err.label).toBe("my-query");
    expect(err.paths).toEqual(["0.count"]);
    expect(err.message).not.toContain("secret-value");
  });
});

describe("rawBigIntToNumber", () => {
  it("bigint 轉 number", () => {
    expect(parseRawRows("t", z.object({ n: rawBigIntToNumber }), [{ n: 42n }])).toEqual([
      { n: 42 },
    ]);
  });

  it("number 不收（聚合應回 bigint，number 代表 SQL 被改）", () => {
    expect(() => parseRawRows("t", z.object({ n: rawBigIntToNumber }), [{ n: 42 }])).toThrow(
      RawRowValidationError
    );
  });

  it("超出安全整數丟錯", () => {
    expect(() =>
      parseRawRows("t", z.object({ n: rawBigIntToNumber }), [
        { n: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
      ])
    ).toThrow(RawRowValidationError);
  });
});

describe("rawAggregateNumber", () => {
  it("number/bigint/Decimal 都轉 number", () => {
    const rows = parseRawRows("t", z.object({ n: rawAggregateNumber }), [
      { n: 1.5 },
      { n: 2n },
      { n: new Prisma.Decimal("3.25") },
    ]);
    expect(rows).toEqual([{ n: 1.5 }, { n: 2 }, { n: 3.25 }]);
  });

  it("字串數字不收", () => {
    expect(() => parseRawRows("t", z.object({ n: rawAggregateNumber }), [{ n: "42" }])).toThrow(
      RawRowValidationError
    );
  });
});
