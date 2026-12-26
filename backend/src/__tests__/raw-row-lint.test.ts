/**
 * eslint.config.mjs 的 no-restricted-syntax 規則禁止
 * $queryRaw 手寫物件列型別（純投影用 Pick<Model, ...>、聚合列用
 * zod schema 驗證，見 src/db/raw-rows.ts）。確認 selector 真的
 * 會觸發、也不誤擋 Pick 寫法（比照 log-pii-lint）。
 */
import { lintProbe } from "../../test-helpers/lint-probe";

describe("raw row lint rule", () => {
  jest.setTimeout(30000);

  it("flags hand-written object row type", () => {
    const source =
      "declare const prisma: { $queryRaw<T>(q: unknown): Promise<T> };\n" +
      "void prisma.$queryRaw<Array<{ id: string }>>(`SELECT id`);\n";
    const messages = lintProbe("src/__raw_probe__.ts", source);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]!.message).toContain("Pick<Model");
  });

  it("flags hand-written object row type in tagged template", () => {
    const source =
      "declare const prisma: { $queryRaw<T>(q: unknown): Promise<T> };\n" +
      "void prisma.$queryRaw<Array<{ id: string }>>`SELECT id`;\n";
    const messages = lintProbe("src/__raw_probe__.ts", source);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]!.message).toContain("Pick<Model");
  });

  it("allows Pick<Model> row type", () => {
    const source =
      "declare const prisma: { $queryRaw<T>(q: unknown): Promise<T> };\n" +
      'type Viewer = { id: string };\nvoid prisma.$queryRaw<Array<Pick<Viewer, "id">>>(`SELECT id`);\n';
    expect(lintProbe("src/__raw_probe__.ts", source)).toHaveLength(0);
  });
});
