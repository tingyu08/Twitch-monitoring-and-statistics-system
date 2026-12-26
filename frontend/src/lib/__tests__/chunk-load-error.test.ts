import { isChunkLoadError } from "../chunk-load-error";

// 第 6 輪審查 ACB：chunk 分類共用函式（回報去重 + boundary 是否
// 自動重置）。涵蓋 webpack/Turbopack/各瀏覽器 dynamic import
// 失敗訊息；一般 render 錯誤與非 Error 值不得誤判（誤判會讓
// render 錯誤卡失去新資料自動恢復）。
describe("isChunkLoadError (ACB)", () => {
  it.each([
    ["webpack ChunkLoadError name", Object.assign(new Error("x"), { name: "ChunkLoadError" })],
    ["webpack loading chunk", new Error("Loading chunk 123 failed")],
    ["Turbopack failed to load chunk", new Error("Failed to load chunk /_next/static/x.js")],
    ["loading css chunk", new Error("Loading CSS chunk 5 failed")],
    [
      "Chrome dynamic import",
      new Error("Failed to fetch dynamically imported module: https://x/y.js"),
    ],
    ["Firefox dynamic import", new Error("error loading dynamically imported module")],
    ["Safari dynamic import", new Error("Importing a module script failed.")],
  ])("%s 判為 chunk 錯誤", (_label, error) => {
    expect(isChunkLoadError(error)).toBe(true);
  });

  it.each([
    ["一般 render 錯誤", new Error("Cannot read properties of undefined")],
    ["null", null],
    ["undefined", undefined],
    ["字串 throw", "Loading chunk failed"],
    ["數字 throw", 42],
  ])("%s 不判為 chunk 錯誤", (_label, error) => {
    expect(isChunkLoadError(error)).toBe(false);
  });
});
