/**
 * AER（rescore-2 #61）：後端位址單一解析來源。
 *
 * 以前 5 份解析順序不同（httpClient / getApiUrl / socket / useWebSocket /
 * server backend-url / next.config rewrites / CSP），設定不全時推播
 * 無聲失效。純函式放共用 JS（比照 csp.js 先例）：next.config.mjs 與
 * src/lib/backend-url.ts 共用同一份，候選值由呼叫端以字面
 * process.env.NEXT_PUBLIC_* 傳入（動態 key 在 client bundle 讀不到）。
 *
 * 統一順序：(server-only BACKEND_URL) → NEXT_PUBLIC_BACKEND_URL →
 * NEXT_PUBLIC_API_BASE_URL → NEXT_PUBLIC_API_URL。trim + origin 正規化，
 * 無效值跳過看下一個；dev fallback http://localhost:4000，production
 * 缺設定回 null 由呼叫端明確警告/停用，不再靜默連 localhost。
 */

const DEV_BACKEND_URL = "http://localhost:4000";

/** 從候選值挑第一個合法 origin；全缺/全無效回 null。 */
function pickBackendOrigin(candidates) {
  for (const candidate of candidates) {
    const value = typeof candidate === "string" ? candidate.trim() : "";
    if (!value) continue;
    try {
      return new URL(value).origin;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 解析後端位址：有合法候選值回 origin；production 缺設定回 null
 * （呼叫端警告/停用），其餘環境回 dev fallback。
 */
function resolveBackendUrl(candidates, nodeEnv) {
  const origin = pickBackendOrigin(candidates);
  if (origin) return origin;
  return nodeEnv === "production" ? null : DEV_BACKEND_URL;
}

module.exports = { DEV_BACKEND_URL, pickBackendOrigin, resolveBackendUrl };
