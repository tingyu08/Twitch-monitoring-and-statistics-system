/**
 * Tests for the shared Prisma error classifier (Round 2 review, M5).
 * The classifier is shared by the heartbeat bisect and the cheer flush.
 */
import {
  isDataError,
  isInfrastructureError,
  isStatementTimeoutError,
  isTransientDbError,
  errorCodeOf,
} from "../db-errors";
import { TimeoutError } from "../timeout.utils";

function prismaError(code: string, meta?: Record<string, unknown>) {
  return Object.assign(new Error(`Prisma error ${code}`), { code, meta });
}

describe("isDataError", () => {
  it("treats allowlisted Prisma codes as data errors", () => {
    for (const code of ["P2000", "P2002", "P2003", "P2004", "P2011", "P2019", "P2023"]) {
      expect(isDataError(prismaError(code))).toBe(true);
    }
  });

  it("treats P2010 as a data error only for SQLSTATE 22/23 in meta.code", () => {
    expect(isDataError(prismaError("P2010", { code: "23505" }))).toBe(true);
    expect(isDataError(prismaError("P2010", { code: "22003" }))).toBe(true);
    expect(isDataError(prismaError("P2010", { code: "40001" }))).toBe(false);
    expect(isDataError(prismaError("P2010"))).toBe(false);
  });

  // 第 6 輪審查 BY：索引列超過 btree 上限（54000）重試永遠失敗，視為資料錯誤
  it("treats P2010 with SQLSTATE 54000 (program limit exceeded) as a data error", () => {
    expect(isDataError(prismaError("P2010", { code: "54000" }))).toBe(true);
    expect(
      isDataError(prismaError("P2010", { driverAdapterError: { cause: { code: "54000" } } }))
    ).toBe(true);
    // 其他 54 類（如 54001 statement_too_complex）不在範圍內
    expect(isDataError(prismaError("P2010", { code: "54001" }))).toBe(false);
  });

  it("reads the SQLSTATE from the driver-adapter error shape", () => {
    const error = prismaError("P2010", {
      driverAdapterError: { cause: { code: "23505" } },
    });
    expect(isDataError(error)).toBe(true);
  });

  it("treats connection and timeout codes as transient, not data errors", () => {
    for (const code of ["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"]) {
      expect(isDataError(prismaError(code))).toBe(false);
    }
  });

  it("treats plain and non-Prisma errors as transient", () => {
    expect(isDataError(new Error("tx boom"))).toBe(false);
    expect(isDataError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(false);
    expect(isDataError(null)).toBe(false);
  });
});

describe("isInfrastructureError", () => {
  it("matches Prisma connection codes", () => {
    for (const code of ["P1001", "P1002", "P1008", "P1017", "P2024", "P2037"]) {
      expect(isInfrastructureError(prismaError(code))).toBe(true);
    }
  });

  it("matches pg driver connection error codes", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE"]) {
      expect(isInfrastructureError(Object.assign(new Error(code), { code }))).toBe(true);
    }
  });

  it("does not match data errors or plain errors", () => {
    expect(isInfrastructureError(prismaError("P2003"))).toBe(false);
    expect(isInfrastructureError(new Error("tx boom"))).toBe(false);
  });

  // 第 6 輪審查 KR：pg-pool 取連線逾時無 code，但只可能是池問題，
  // bisect 必須提早中止而非拆到單筆逐筆等池逾時
  it("matches pg-pool acquire timeout (no error code)", () => {
    expect(isInfrastructureError(new Error("timeout exceeded when trying to connect"))).toBe(true);
  });
});

describe("isTransientDbError", () => {
  it("matches pg-pool acquire timeout (KR)", () => {
    expect(isTransientDbError(new Error("timeout exceeded when trying to connect"))).toBe(true);
  });

  it("matches new-connection timeout via connection terminated (KR)", () => {
    expect(isTransientDbError(new Error("Connection terminated due to connection timeout"))).toBe(
      true
    );
  });

  it("does not match plain errors", () => {
    expect(isTransientDbError(new Error("tx boom"))).toBe(false);
  });

  // YZ：唯讀查詢 withTimeout 的 TimeoutError 放在 retry 內層時
  // 不可被判 transient，否則卡住的查詢會被重試數次、各等滿逾時。
  it("does not match withTimeout TimeoutError (YZ)", () => {
    expect(isTransientDbError(new TimeoutError("fetchMonitoredChannels timed out", 30000))).toBe(
      false
    );
  });

  // YU：lock_timeout 55P03 該句確定未寫入，transient（不消耗丟棄
  // 上限、冪等寫入可重試）且 infrastructure（bisect 提早中止）；
  // raw query 外層 P2010、SQLSTATE 在 meta/cause 兩種形狀都要認。
  // ADP：statement_timeout 57014 列 transient（可重排不消耗丟棄
  // 次數）且 infrastructure（bisect 提早中止），isStatementTimeoutError
  // 供 db-retry 排除立即重試。
  it("matches lock_timeout 55P03 as transient and infrastructure (YU)", () => {
    const shapes = [
      prismaError("P2010", { code: "55P03" }),
      prismaError("P2010", { driverAdapterError: { cause: { code: "55P03" } } }),
      Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
    ];
    for (const error of shapes) {
      expect(isTransientDbError(error)).toBe(true);
      expect(isInfrastructureError(error)).toBe(true);
      expect(isDataError(error)).toBe(false);
    }
    const canceled = prismaError("P2010", { code: "57014" });
    expect(isTransientDbError(canceled)).toBe(true);
    expect(isInfrastructureError(canceled)).toBe(true);
    expect(isStatementTimeoutError(canceled)).toBe(true);
    expect(isStatementTimeoutError(shapes[0])).toBe(false);
  });
});

describe("errorCodeOf", () => {
  it("returns the string code and undefined otherwise", () => {
    expect(errorCodeOf(prismaError("P2003"))).toBe("P2003");
    expect(errorCodeOf(new Error("no code"))).toBeUndefined();
    expect(errorCodeOf(null)).toBeUndefined();
  });
});
