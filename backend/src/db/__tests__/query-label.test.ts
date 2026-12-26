/**
 * AEJ（rescore-2 #9）：慢查詢 label 與 SQL 指紋歸因。
 */
import { getQueryLabel, withQueryLabel } from "../query-label";
import { buildSlowQueryKey, extractSqlFingerprint } from "../slow-query-logger";

describe("withQueryLabel", () => {
  it("在 fn 執行期間提供 label，結束後清除", async () => {
    expect(getQueryLabel()).toBeUndefined();
    const seen = await withQueryLabel("job:diff", async () => getQueryLabel());
    expect(seen).toBe("job:diff");
    expect(getQueryLabel()).toBeUndefined();
  });

  it("惰性 thenable（PrismaPromise 形狀）在 .then 時仍看得到 label", async () => {
    // PrismaPromise 直到 .then 才執行；withQueryLabel 必須在
    // ALS 範圍內 await，否則查詢開始時 label 已消失。
    let labelAtExecution: string | undefined;
    const lazy = {
      then(onFulfilled: (value: string) => void) {
        labelAtExecution = getQueryLabel();
        onFulfilled("done");
      },
    };
    const result = await withQueryLabel("lazy:query", () => lazy as unknown as Promise<string>);
    expect(result).toBe("done");
    expect(labelAtExecution).toBe("lazy:query");
  });

  it("巢狀時內層覆寫外層", async () => {
    const seen = await withQueryLabel("outer", async () =>
      withQueryLabel("inner", async () => getQueryLabel())
    );
    expect(seen).toBe("inner");
  });
});

describe("extractSqlFingerprint", () => {
  it("從 Prisma.Sql strings 萃取，參數值不進指紋", () => {
    const fp = extractSqlFingerprint({
      strings: ["SELECT * FROM viewers WHERE id = ", " AND name = ", ""],
      values: ["secret-id", "secret-name"],
    });
    expect(fp).toBeDefined();
    expect(fp?.text).toContain("SELECT * FROM viewers WHERE id = ?");
    expect(fp?.text).not.toContain("secret");
    expect(fp?.hash).toMatch(/^[0-9a-f]{8}$/);
  });

  it("Prisma.join 的 IN 清單長度不同得到同一 hash", () => {
    const one = extractSqlFingerprint({ strings: ["SELECT id FROM t WHERE id IN (", ")"] });
    const many = extractSqlFingerprint({
      strings: ["SELECT id FROM t WHERE id IN (", ", ", ", ", ")"],
    });
    expect(one?.hash).toBe(many?.hash);
  });

  it("多列 VALUES 列數不同得到同一 hash", () => {
    const oneRow = extractSqlFingerprint({
      strings: ["INSERT INTO t (a, b) VALUES (", ", ", ")"],
    });
    const threeRows = extractSqlFingerprint({
      strings: ["INSERT INTO t (a, b) VALUES (", ", ", "), (", ", ", "), (", ", ", ")"],
    });
    expect(oneRow?.hash).toBe(threeRows?.hash);
  });

  it("前段相同、後段不同的查詢 hash 不同", () => {
    const lifetime = extractSqlFingerprint({
      strings: [`SELECT ${"x".repeat(200)} FROM viewer_channel_lifetime_stats`],
    });
    const summary = extractSqlFingerprint({
      strings: [`SELECT ${"x".repeat(200)} FROM viewer_channel_summary`],
    });
    expect(lifetime?.hash).not.toBe(summary?.hash);
  });

  it("引號字面值換成 ?，一般查詢物件回 undefined", () => {
    const fp = extractSqlFingerprint("SELECT * FROM t WHERE source = 'chat'");
    expect(fp?.text).toContain("source = '?'");
    expect(fp?.text).not.toContain("chat");
    expect(extractSqlFingerprint({ where: { id: 1 } })).toBeUndefined();
    expect(extractSqlFingerprint(undefined)).toBeUndefined();
  });
});

describe("buildSlowQueryKey", () => {
  it("label 與 hash 都進 key，label 不取代指紋", () => {
    expect(
      buildSlowQueryKey({
        model: undefined,
        operation: "$queryRaw",
        label: "job:a",
        sqlHash: "abcd1234",
      })
    ).toBe("Raw.$queryRaw#abcd1234[job:a]");
    expect(buildSlowQueryKey({ model: "User", operation: "findMany" })).toBe("User.findMany");
  });
});
