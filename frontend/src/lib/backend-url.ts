/**
 * AER（rescore-2 #61）：後端位址解析的 src 入口。
 *
 * 解析本體在 frontend/backend-url.js（與 next.config.mjs 共用）；
 * 本檔只負責以字面 NEXT_PUBLIC 變數傳入候選值——動態 key
 * 在 client bundle 讀不到，且 env-example-coverage 靠字面掃描。
 * 每次呼叫重讀（NEXT_PUBLIC 變數是 build 時寫死，重讀只是保留既有
 * 測試/SSR 語意，不代表 runtime 可改）。
 */
import { resolveBackendUrl } from "../../backend-url.js";

/** 公開順序（瀏覽器/socket/CSP）：不含 server-only BACKEND_URL。 */
export function resolvePublicBackendUrl(): string | null {
  return resolveBackendUrl(
    [
      process.env.NEXT_PUBLIC_BACKEND_URL,
      process.env.NEXT_PUBLIC_API_BASE_URL,
      process.env.NEXT_PUBLIC_API_URL,
    ],
    process.env.NODE_ENV
  );
}

/** Server 順序：BACKEND_URL 優先，其餘同公開順序。 */
export function resolveServerBackendUrl(): string | null {
  return resolveBackendUrl(
    [
      process.env.BACKEND_URL,
      process.env.NEXT_PUBLIC_BACKEND_URL,
      process.env.NEXT_PUBLIC_API_BASE_URL,
      process.env.NEXT_PUBLIC_API_URL,
    ],
    process.env.NODE_ENV
  );
}

let warnedMissing = false;

/**
 * production 缺後端位址設定時明確警告（只警告一次）：以前 socket
 * 靜默連 localhost、推播無聲失效，部署者無從得知。
 */
export function warnMissingBackendUrlOnce(context: string): void {
  if (warnedMissing) return;
  warnedMissing = true;
  console.error(
    `[backend-url] ${context}：production 未設定後端位址` +
      "（NEXT_PUBLIC_BACKEND_URL / NEXT_PUBLIC_API_BASE_URL / NEXT_PUBLIC_API_URL），" +
      "即時推播已停用，請檢查部署環境變數並重新 build。"
  );
}
