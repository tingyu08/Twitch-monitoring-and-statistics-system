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
 * 順序與 frontend/next.config.mjs 的 rewrites 保持一致（該檔無法 import
 * TS util，兩邊互相註明）：BACKEND_URL（server-only）→
 * NEXT_PUBLIC_BACKEND_URL → NEXT_PUBLIC_API_BASE_URL → NEXT_PUBLIC_API_URL。
 * 用 new URL().origin 正規化，設定值帶尾斜線或 /api path 都不會串出
 * /api/api/...；解析失敗視為未設定，繼續看下一個。
 *
 * NEXT_PUBLIC_* 在 server 程式碼裡是 build 時寫死的值，handler 內呼叫
 * 只是避免 import 時 throw，不代表 runtime 可改。production 缺設定回
 * null，由呼叫端回 502 / 導向錯誤頁，不要 fallback 到 localhost。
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

  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (!value) continue;
    try {
      return new URL(value).origin;
    } catch {
      continue;
    }
  }

  const nodeEnv = env?.NODE_ENV ?? process.env.NODE_ENV;
  return nodeEnv === "production" ? null : "http://localhost:4000";
}
