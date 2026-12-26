/**
 * 取得 API 完整 URL
 *
 * 在開發環境中，直接連接後端以避免 Next.js rewrites 的效能問題
 * 在生產環境中，使用相對路徑讓 Next.js rewrites 處理 CORS
 *
 * AER（#61）：位址解析統一走 lib/backend-url（順序與 socket/server
 * 一致）；dev fallback 統一 http://localhost:4000（原 127.0.0.1
 * 跨站不帶 SameSite=Lax cookie，localhost 才帶）。
 */
import {
  resolvePublicBackendUrl,
  resolveServerBackendUrl,
  warnMissingBackendUrlOnce,
} from "../backend-url";

export function getApiUrl(endpoint: string): string {
  // 確保 endpoint 以 / 開頭
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;

  // P1 Fix: 開發環境直連後端（避免 rewrites 延遲），生產環境瀏覽器走相對路徑以保留同源 cookie
  if (typeof window !== "undefined" && process.env.NODE_ENV === "production") {
    return path;
  }

  const backendUrl =
    typeof window === "undefined" ? resolveServerBackendUrl() : resolvePublicBackendUrl();
  if (backendUrl === null) {
    warnMissingBackendUrlOnce("getApiUrl");
    return path;
  }
  return `${backendUrl}${path}`;
}
