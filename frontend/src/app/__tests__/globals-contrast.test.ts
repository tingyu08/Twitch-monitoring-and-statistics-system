/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

// ACH：bg-card 等 shadcn token 曾因缺 @theme 映射編譯後不存在（class 在
// DOM 上也測不出來），故實際編譯 globals.css 鎖產生結果；theme-text-*
// 曾重複定義兩組互相覆蓋，鎖單一定義與合併後的值（primary 粗體不可丟）。
const globalsPath = path.join(__dirname, "..", "globals.css");
const source = readFileSync(globalsPath, "utf8");

describe("globals.css 對比 token（ACH）", () => {
  it("theme-text-primary/secondary/muted 各只有一組定義", () => {
    for (const name of ["theme-text-primary", "theme-text-secondary", "theme-text-muted"]) {
      const definitions = source.match(new RegExp(`^\\s*\\.${name} \\{`, "gm")) ?? [];
      expect(definitions).toHaveLength(1);
    }
    expect(source).toContain("@apply text-gray-900 dark:text-gray-100 font-bold;");
    expect(source).toContain("@apply text-gray-600 dark:text-gray-200;");
    expect(source).toContain("@apply text-gray-600 dark:text-purple-200;");
    expect(source).not.toContain("text-gray-600/60");
  });

  it("@theme inline 映射 card/muted/border 且 muted-foreground 變數達 AA 值", () => {
    expect(source).toContain("@theme inline {");
    for (const mapping of [
      "--color-card: var(--card);",
      "--color-card-foreground: var(--card-foreground);",
      "--color-muted: var(--muted);",
      "--color-muted-foreground: var(--muted-foreground);",
      "--color-border: var(--border);",
    ]) {
      expect(source).toContain(mapping);
    }
    expect(source).toContain("--muted-foreground: #4b5563;");
    expect(source).toContain("--muted-foreground: #d1d5db;");
  });

  it("編譯後 bg-card/border-border/text-muted-foreground 真的產生且走 var", async () => {
    const result = await postcss([tailwindcss()]).process(source, { from: globalsPath });
    const css = result.css;
    expect(css).toMatch(/\.bg-card \{\s*background-color: var\(--card\);/);
    expect(css).toMatch(/\.border-border \{\s*border-color: var\(--border\);/);
    expect(css).toMatch(/\.text-muted-foreground \{\s*color: var\(--muted-foreground\);/);
    expect(css).toMatch(/\.theme-text-primary \{[^}]*font-weight: var\(--font-weight-bold\);/);
    expect(css).toMatch(/\.theme-text-muted \{\s*color: var\(--color-gray-600\);/);
    expect(css).toContain("color: var(--color-purple-200);");
  }, 30000);
});
