// csp.js 的型別宣告。tsconfig allowJs: false，
// src/proxy.ts import ../csp.js 需此宣告才不會 TS7016；next.config.mjs
// 與 jest require 不受影響。簽名與 csp.js 保持一致。
export interface CspOptions {
  isDev?: boolean;
  backendUrl?: string | null | undefined;
  gaId?: string | null | undefined;
}

export declare function buildCsp(options?: CspOptions): string;

export declare function buildReportOnlyCsp(options: CspOptions & { nonce: string }): string;

export declare function buildSecurityHeaders(
  options?: CspOptions
): { key: string; value: string }[];
