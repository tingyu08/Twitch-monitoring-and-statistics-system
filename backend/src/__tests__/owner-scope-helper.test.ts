/**
 * test-helpers/owner-scope 自身的測試：擁有者條件少掉時 helper 必須真的
 * 回傳他人的列，否則靠它的測試全部假綠。
 */
import { renderRawSql, scopedTable } from "../../test-helpers/owner-scope";
import type { FixtureRow } from "../../test-helpers/owner-scope";

describe("scopedTable", () => {
  const day1 = new Date("2026-02-01T00:00:00.000Z");
  const day2 = new Date("2026-02-02T00:00:00.000Z");
  const table = scopedTable([
    { id: "own", viewerId: "v1", channelId: "c1", date: day1, bits: null },
    { id: "others", viewerId: "v2", channelId: "c1", date: day2, bits: 5 },
  ]);
  const ids = async (where: FixtureRow) => {
    const rows = await table.findMany({ where });
    return rows.map((row) => row.id);
  };

  it("有擁有者條件只回本人的列，條件少掉或為 undefined 時連他人的列一起回", async () => {
    expect(await ids({ viewerId: "v1", channelId: "c1" })).toEqual(["own"]);
    expect(await ids({ channelId: "c1" })).toEqual(["own", "others"]);
    expect(await ids({ viewerId: undefined })).toEqual(["own", "others"]);
    expect(await table.findMany()).toHaveLength(2);
  });

  it("OR 任一分支沒有條件就連他人的列一起回", async () => {
    expect(await ids({ OR: [{ viewerId: "v1" }, { viewerId: "v3" }] })).toEqual(["own"]);
    expect(await ids({ OR: [{ viewerId: "v3" }, {}] })).toEqual(["own", "others"]);
  });

  it.each<[FixtureRow, string[]]>([
    [{ date: day2 }, ["others"]],
    [{ date: { gt: day1 } }, ["others"]],
    [{ date: { gte: day1, lt: day2 } }, ["own"]],
    [{ date: { lte: day1 } }, ["own"]],
    [{ id: { in: ["others", "x"] } }, ["others"]],
    [{ viewerId: { not: "v1" } }, ["others"]],
    [{ bits: { gt: 0 } }, ["others"]],
    [{ bits: { not: 9 } }, ["others"]],
  ])("where %j", async (where, expected) => {
    expect(await ids(where)).toEqual(expected);
  });

  it("findFirst 與 findUnique 回第一筆符合的列，沒有則回 null", async () => {
    expect(await table.findFirst({ where: { channelId: "c1" } })).toMatchObject({ id: "own" });
    expect(await table.findUnique({ where: { viewerId: "v3" } })).toBeNull();
  });

  it("groupBy 先套 where 再去重", async () => {
    const by = ["channelId"];
    expect(await table.groupBy({ by })).toEqual([{ channelId: "c1" }]);
    expect(await table.groupBy({ by, where: { viewerId: "v3" } })).toEqual([]);
  });

  it("不支援的運算子與夾具缺欄位都 throw，不默默放行", async () => {
    await expect(ids({ id: { startsWith: "o" } })).rejects.toThrow("startsWith");
    await expect(ids({ streamerId: "s1" })).rejects.toThrow("streamerId");
  });
});

describe("renderRawSql", () => {
  it("綁定值代回原位、空白收成單行", () => {
    const render = (...call: unknown[]) => renderRawSql(call);
    const sql = render`
      SELECT id FROM t
      WHERE "viewerId" = ${"v1"} AND n >= ${3}
    `;
    expect(sql).toBe(`SELECT id FROM t WHERE "viewerId" = 'v1' AND n >= '3'`);
  });
});
