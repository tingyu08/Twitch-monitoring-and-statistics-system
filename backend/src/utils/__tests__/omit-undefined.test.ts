import { omitUndefined } from "../omit-undefined";

describe("omitUndefined", () => {
  it("移除 undefined 鍵，保留 null 與 falsy 值", () => {
    const result = omitUndefined<{ a?: string; b: string | null; c: number; d: boolean }>({
      a: undefined,
      b: null,
      c: 0,
      d: false,
    });
    expect(result).toEqual({ b: null, c: 0, d: false });
    expect("a" in result).toBe(false);
  });

  it("不修改輸入物件", () => {
    const input = { a: undefined as string | undefined, b: "x" };
    omitUndefined<{ a?: string; b: string }>(input);
    expect("a" in input).toBe(true);
  });
});
