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
    // 第 6 輪審查 VZ（rescore TEST-6）：覆蓋率骨架。門檻不在這裡先填猜的
    // 數字——裝好 @vitest/coverage-v8（與 vitest 同版）後先量測，再依 repo
    // ratchet 慣例（無條件捨去後 statements/functions/lines -2、branches -3）
    // 填 thresholds，並給 background 單檔門檻避免被 content 平均掉。
    // popup 的 App.tsx 沒有測試，不納入 include。
    coverage: {
      provider: "v8",
      include: ["src/background/**/*.ts", "src/content/**/*.ts"],
      reporter: ["text", "json-summary"],
    },
  },
});
