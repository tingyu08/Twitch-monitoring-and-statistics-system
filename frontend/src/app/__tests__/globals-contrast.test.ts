/**
 * @jest-environment node
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// bg-card 等 shadcn token 曾因缺 @theme 映射編譯後不存在（class 在
// DOM 上也測不出來），故實際編譯 globals.css 鎖產生結果；theme-text-*
// 曾重複定義兩組互相覆蓋，鎖單一定義與合併後的值（primary 粗體不可丟）。
const globalsPath = path.join(__dirname, "..", "globals.css");
const source = readFileSync(globalsPath, "utf8");

// 在子行程以真 Node 載入 @tailwindcss/postcss：它相依只提供 ESM 的套件，
// jest 在 CI 的 Node 版本無法 require。cwd 必須是 frontend：外掛以 cwd
// 為 class 掃描根目錄，換目錄會漏產生規則。timeout 須短於各案的 30 秒，
// 同步呼叫期間 jest 的逾時不會觸發。
const compileScript = path.join(__dirname, "compile-tailwind-css.mjs");
function compileCss(css: string): string {
  return execFileSync(process.execPath, [compileScript, globalsPath], {
    cwd: path.join(__dirname, "..", "..", ".."),
    input: css,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 25_000,
  });
}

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

  it("編譯後 bg-card/border-border/text-muted-foreground 真的產生且走 var", () => {
    const css = compileCss(source);
    expect(css).toMatch(/\.bg-card \{\s*background-color: var\(--card\);/);
    expect(css).toMatch(/\.border-border \{\s*border-color: var\(--border\);/);
    expect(css).toMatch(/\.text-muted-foreground \{\s*color: var\(--muted-foreground\);/);
    expect(css).toMatch(/\.theme-text-primary \{[^}]*font-weight: var\(--font-weight-bold\);/);
    expect(css).toMatch(/\.theme-text-muted \{\s*color: var\(--color-gray-600\);/);
    expect(css).toContain("color: var(--color-purple-200);");
  }, 30000);
});

// fade-in/zoom-in-95/slide-in-from-bottom-4/animate-fade-in 曾無
// 定義、編譯後不存在（class 在 DOM 上測不出來）；改以 CSS 變數組合
// 入場動畫，鎖編譯結果、順序與 fill 模式，並掃 src 實際用到的
// 動畫 class 逐一斷言有對應規則，防再寫死 class。
describe("globals.css 入場動畫（ACM）", () => {
  it("編譯後 animate-in 組合規則存在、backwards 且變數重設在修飾 class 之前", () => {
    const css = compileCss(`${source}\n@source inline("duration-500");\n`);
    expect(css).toMatch(/@keyframes enter \{[^}]*opacity: var\(--enter-opacity, 1\);/);
    expect(css).toMatch(
      /\.animate-in \{[^}]*--enter-opacity: initial;[^}]*animation-name: enter;[^}]*animation-duration: var\(--tw-duration, 200ms\);[^}]*animation-fill-mode: backwards;/
    );
    // both/forwards 結束後視同 will-change:transform，會困住 fixed 子孫
    expect(css).not.toContain("animation-fill-mode: both");
    expect(css).not.toContain("animation-fill-mode: forwards");
    expect(css).toMatch(/\.fade-in \{\s*--enter-opacity: 0;/);
    expect(css).toMatch(/\.zoom-in-95 \{\s*--enter-scale: 0\.95;/);
    expect(css).toMatch(/\.slide-in-from-bottom-4 \{\s*--enter-translate-y: 1rem;/);
    expect(css).toMatch(/\.slide-in-from-top-2 \{\s*--enter-translate-y: -0\.5rem;/);
    // 修飾 class 必須在 .animate-in 之後，否則變數重設蓋掉修飾值
    const animateInAt = css.indexOf(".animate-in {");
    for (const modifier of [".fade-in {", ".zoom-in-95 {", ".slide-in-from-bottom-4 {"]) {
      expect(css.indexOf(modifier)).toBeGreaterThan(animateInAt);
    }
    // reduced-motion 關閉入場動畫，且排在 .animate-in 之後才蓋得過
    const reducedAt = css.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedAt).toBeGreaterThan(animateInAt);
    expect(css.slice(reducedAt)).toMatch(/\.animate-in \{\s*animation: none;/);
    // reduced 涵蓋 pulse/heatmap-cell；spin 改透明度呼吸不靜止
    // （多數 spinner 無伴隨文字，animation:none 像當機）
    expect(css.slice(reducedAt)).toMatch(/\.animate-pulse \{\s*animation: none;/);
    expect(css.slice(reducedAt)).toMatch(/\.heatmap-cell \{\s*animation: none;/);
    expect(css.slice(reducedAt)).toMatch(
      /\.animate-spin \{\s*animation: spinner-fade 2s ease-in-out infinite;/
    );
    expect(css).toMatch(/@keyframes spinner-fade \{\s*50% \{\s*opacity: 0\.35;/);
    // heatmap-cell 規則須在 reduced 區塊之前才蓋得過；fill backwards
    const heatmapAt = css.indexOf(".heatmap-cell {");
    expect(heatmapAt).toBeGreaterThan(-1);
    expect(heatmapAt).toBeLessThan(reducedAt);
    expect(css).toMatch(
      /\.heatmap-cell \{\s*animation: fadeIn 0\.5s ease-in-out var\(--heatmap-delay, 0ms\) backwards;/
    );
    // duration-* 寫入 --tw-duration 供 animate-in 讀取
    expect(css).toMatch(/\.duration-500 \{[^}]*--tw-duration: 500ms;/);
    // 死 keyframes 已刪、Heatmap inline 引用的 fadeIn 保留
    expect(css).not.toContain("@keyframes slideIn");
    expect(css).toContain("@keyframes fadeIn");
    // theme-btn-primary hover 700 階（500 階白字不過 AA）
    expect(source).toContain("hover:from-purple-700 hover:to-pink-700");
    expect(source).not.toContain("hover:from-purple-500 hover:to-pink-500");
  }, 30000);

  it("src 非測試 tsx 用到的動畫 class 編譯後都有對應規則", () => {
    const srcRoot = path.join(__dirname, "..", "..");
    const used = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") walk(full);
        } else if (entry.name.endsWith(".tsx")) {
          const text = readFileSync(full, "utf8");
          for (const match of text.matchAll(
            /\b(animate-[a-z0-9-]+|fade-in|zoom-in-\d+|slide-in-from-[a-z]+-\d+)\b/g
          )) {
            used.add(match[1]!);
          }
        }
      }
    };
    walk(srcRoot);
    expect(used.size).toBeGreaterThan(0);
    const css = compileCss(`${source}\n@source inline("${[...used].join(" ")}");\n`);
    // reduced 區塊自帶 .animate-spin/.animate-pulse 規則，只查
    // 全文會讓 Tailwind 未產生也綠；改查 reduced 區塊之前的 CSS
    const beforeReduced = css.slice(0, css.indexOf("@media (prefers-reduced-motion: reduce)"));
    for (const cls of used) {
      expect(beforeReduced).toContain(`.${cls} {`);
    }
  }, 30000);
});

// 實心紫鈕 hover purple-500 白字約 4.12:1 不過 AA（三處已改
// 700 階）；Heatmap inline animation reduced-motion 關不掉。掃 src
// 鎖兩者不回潮，平行批合併帶回舊寫法也會紅。
describe("ACR 對比與 reduced-motion 掃描鎖", () => {
  const srcRoot = path.join(__dirname, "..", "..");
  const tsxFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__tests__") walk(full);
      } else if (entry.name.endsWith(".tsx")) {
        tsxFiles.push(full);
      }
    }
  };
  walk(srcRoot);

  it("無 hover:bg-purple-500 實心鈕（白字不過 AA，hover 須 700 階）", () => {
    const offenders = tsxFiles.filter((file) =>
      /(?<![\w-])hover:bg-purple-500(?![\w/-])/.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  // 設定對話框寫死 gray-900/gray-800，gray-500 小字僅
  // 3.67/3.04；匯出綠鈕白字 green-600/hover green-500 僅
  // 3.22/2.22；privacy-policy 漸層最差站 purple-900 上 gray-400
  // 小字 3.33–4.21、purple-400 徽章/連結 2.92/3.50。鎖三處不回潮
  // （regex 只比 class 形狀，註解寫色名不觸發；privacy 的 h1
  // from-purple-400 與圓點 bg-purple-400 非文字色不誤傷）。
  it("ACX 設定子元件無 gray-500 文字/placeholder", () => {
    const dir = path.join(srcRoot, "features/streamer-dashboard/components");
    for (const name of [
      "StreamTitleField.tsx",
      "TagsField.tsx",
      "GameCategoryField.tsx",
      "ManageTemplatesDialog.tsx",
      "SaveTemplateDialog.tsx",
      "StreamSettingsEditor.tsx",
    ]) {
      const text = readFileSync(path.join(dir, name), "utf8");
      expect(text).not.toMatch(/(?<![\w-])(?:text|placeholder)-gray-500(?![\w-])/);
    }
  });

  it("ACX RevenueExportMenu 綠鈕 700/800 階（白字達 AA）", () => {
    const menu = readFileSync(
      path.join(srcRoot, "app/[locale]/dashboard/streamer/revenue/RevenueExportMenu.tsx"),
      "utf8"
    );
    expect(menu).not.toMatch(/(?<![\w-])bg-green-[56]00(?![\w/-])/);
    expect(menu).toContain("bg-green-700 hover:bg-green-800");
  });

  it("ACX privacy-policy 無不過 AA 的小字色", () => {
    const page = readFileSync(path.join(srcRoot, "app/[locale]/privacy-policy/page.tsx"), "utf8");
    expect(page).not.toMatch(/(?<![\w-])text-(?:gray-[45]00|purple-400)(?![\w-])/);
  });

  // revenue 圖表卡底最差 gray-800，gray-500 小字僅 3.03；
  // DisplayPreferences 計數 span hover 底 gray-700 僅 2.13。
  // 鎖四檔無 gray-500 文字（gray-300 退回 gray-400 由各檔
  // DOM 斷言鎖，掃描鎖分不出合法 gray-400）。
  it("ADA revenue 圖表與 DisplayPreferences 無 gray-500 文字", () => {
    for (const rel of [
      "features/streamer-dashboard/charts/BitsStats.tsx",
      "features/streamer-dashboard/charts/SubscriptionStats.tsx",
      "features/streamer-dashboard/charts/RevenueOverview.tsx",
      "features/streamer-dashboard/components/DisplayPreferences.tsx",
    ]) {
      const text = readFileSync(path.join(srcRoot, rel), "utf8");
      expect(text).not.toMatch(/(?<![\w-])(?:text|placeholder)-gray-500(?![\w-])/);
    }
  });

  // 匯出完成綠鈕白字 green-600 階僅 3.22，須 700/800 階
  // （4.94/7.09，比照 RevenueExportMenu）。
  it("ADA DataManagementSection 綠鈕 700/800 階（白字達 AA）", () => {
    const section = readFileSync(
      path.join(srcRoot, "features/viewer-settings/components/DataManagementSection.tsx"),
      "utf8"
    );
    expect(section).not.toMatch(/(?<![\w-])bg-green-[56]00(?![\w/-])/);
    expect(section).toContain("bg-green-700 hover:bg-green-800");
  });

  it("HeatmapChart 無 inline animation（改 heatmap-cell class）", () => {
    const heatmap = readFileSync(
      path.join(srcRoot, "features/streamer-dashboard/charts/HeatmapChart.tsx"),
      "utf8"
    );
    expect(heatmap).not.toContain("animation:");
    expect(heatmap).toContain("heatmap-cell");
    expect(heatmap).toContain("--heatmap-delay");
  });
});
