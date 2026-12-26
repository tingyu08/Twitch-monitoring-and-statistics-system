import { resolveBackendUrl } from "../../../backend-url.js";

type BackendEnv = {
  BACKEND_URL?: string;
  NEXT_PUBLIC_BACKEND_URL?: string;
  NEXT_PUBLIC_API_BASE_URL?: string;
  NEXT_PUBLIC_API_URL?: string;
  NODE_ENV?: string;
};

/**
 * Server route handler 專用的後端 origin 解析（第 5 輪審查 AI-2）。
 *
 * AER（#61）：解析本體統一到 frontend/backend-url.js（與
 * next.config.mjs rewrites、lib/backend-url 同一份順序）：
 * BACKEND_URL（server-only）→ NEXT_PUBLIC_BACKEND_URL →
 * NEXT_PUBLIC_API_BASE_URL → NEXT_PUBLIC_API_URL，origin 正規化，
 * 無效值跳過。production 缺設定回 null，由呼叫端回 502 / 導向
 * 錯誤頁，不要 fallback 到 localhost。
 */
export function resolveBackendOrigin(env?: BackendEnv): string | null {
  const candidates = env
    ? [
        env.BACKEND_URL,
        env.NEXT_PUBLIC_BACKEND_URL,
        env.NEXT_PUBLIC_API_BASE_URL,
        env.NEXT_PUBLIC_API_URL,
      ]
    : [
        process.env.BACKEND_URL,
        process.env.NEXT_PUBLIC_BACKEND_URL,
        process.env.NEXT_PUBLIC_API_BASE_URL,
        process.env.NEXT_PUBLIC_API_URL,
      ];
  return resolveBackendUrl(candidates, env?.NODE_ENV ?? process.env.NODE_ENV);
}
