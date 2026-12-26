// AER（#61）：backend-url.js 的型別宣告（比照 csp.d.ts）。
// tsconfig allowJs: false，src/lib/backend-url.ts import 需此宣告；
// next.config.mjs 與 jest require 不受影響。簽名與 backend-url.js 一致。
export declare const DEV_BACKEND_URL: string;
export declare function pickBackendOrigin(
  candidates: Array<string | undefined | null>
): string | null;
export declare function resolveBackendUrl(
  candidates: Array<string | undefined | null>,
  nodeEnv: string | undefined
): string | null;
