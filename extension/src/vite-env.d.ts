/// <reference types="vite/client" />

interface ImportMetaEnv {
  // 後端 API 位址（建置期環境變數）。正式建置沒設會直接失敗（見 vite.config.ts）。
  readonly VITE_API_BASE_URL?: string;
}

// 第 2 輪審查 L5：vite.config.ts 以 define 注入的正規化後端 origin
//（background/index.ts 用它組 API URL，不再直接讀 VITE_API_BASE_URL）。
declare const __API_ORIGIN__: string;
