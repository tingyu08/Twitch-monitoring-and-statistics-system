/**
 * 私人回應（auth/統計）共用 Cache-Control（抽出，
 * YC 統一 login/callback 等 redirect 路徑的副本）。src 內不得再抄
 * 字面量，eslint 守門見 frontend/eslint.config.mjs 的 YC 區塊；
 * 測試斷言保留字面量鎖 wire 值。
 */
// eslint-disable-next-line no-restricted-syntax -- 唯一來源，其他檔請 import 此常數
export const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";
