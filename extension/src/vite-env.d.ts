/// <reference types="vite/client" />

interface ImportMetaEnv {
  // 後端 API 位址（建置期環境變數）。正式建置沒設會直接失敗（見 vite.config.ts）；
  // 本機開發沒設時，background/index.ts 會 fallback 到 http://localhost:4000。
  readonly VITE_API_BASE_URL?: string;
}
