/**
 * 第 6 輪審查 ABX/ACB：chunk 載入失敗的辨識。webpack 丟
 * ChunkLoadError（name），Turbopack/瀏覽器原生 dynamic import
 * 失敗訊息格式各異，一併比對。獨立成檔：SectionErrorBoundary 與
 * ChartChunkBoundary 的測試以明列 export 的 factory mock
 * report-client-error，分類函式放該檔會在測試中變 undefined。
 *
 * 用途：錯誤回報跨區段去重（report-client-error）、局部 boundary
 * 判斷能否以新資料自動重置（chunk 失敗 remount 只再 throw 模組層
 * 快取的 rejection，重置無效、只能整頁 reload）。
 */
// ACB 補 Turbopack 的 "Failed to load chunk"（CI production build
// 為 Turbopack，原 regex 的 "loading chunk" 比對不到、只靠 name）、
// CSS chunk 與 Firefox 的 dynamic import 失敗訊息。
const CHUNK_LOAD_MESSAGE =
  /loading chunk|failed to load chunk|loading css chunk|failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed/i;

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "ChunkLoadError" || CHUNK_LOAD_MESSAGE.test(error.message);
}
