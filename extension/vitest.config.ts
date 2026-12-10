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
  },
});
