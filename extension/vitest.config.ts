import { defineConfig } from "vitest/config";

// Standalone test config（第 3 輪審查 Q）：不要共用 vite.config.ts——它在
// build 沒設 VITE_API_BASE_URL 時會直接 throw，還會載入 crx plugin。
export default defineConfig({
  define: {
    __API_ORIGIN__: JSON.stringify("http://test.local"),
  },
  test: {
    environment: "node",
    include: ["src/__tests__/**/*.test.ts"],
    // 第 6 輪審查 VZ/WO（TEST-6）：覆蓋率 ratchet 門檻（只升不降）。
    // 2026-12-25 本機實測（@vitest/coverage-v8 4.1.12、67 tests 全綠）：
    // 全域 statements 88.23 / branches 81.29 / functions 86.15 / lines 90.35；
    // background 86.92 / 80.45 / 83.33 / 88.59；content 93.47 / 84.48 / 100 / 97.59。
    // 門檻 = 無條件捨去後 statements/functions/lines 減 2、branches 減 3。
    // 2026-12-25 XO 批次複核：XL 合併後全域實測與上列完全相同，
    // 現行全域與 glob 門檻已是公式值，不調升也不調低。
    // background/content 各只有一檔，單獨設門檻避免互相平均掉退步；
    // glob 內的檔案仍計入全域，glob 也不繼承全域門檻。
    // popup 畫面/輪詢與打包產物有測試（AEO），但 App.tsx/popup-status.ts
    // 仍不納入 coverage include，門檻維持 background/content 既有公式。
    coverage: {
      provider: "v8",
      include: ["src/background/**/*.ts", "src/content/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 86,
        branches: 78,
        functions: 84,
        lines: 88,
        "src/background/**/*.ts": {
          statements: 84,
          branches: 77,
          functions: 81,
          lines: 86,
        },
        "src/content/**/*.ts": {
          statements: 91,
          branches: 81,
          functions: 98,
          lines: 95,
        },
      },
    },
  },
});
