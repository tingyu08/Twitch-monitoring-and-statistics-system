/**
 * 私人回應（auth/統計）共用 Cache-Control（第 6 輪審查 XW 抽出，
 * 原本各 route handler 各抄一份）。login/callback 等 redirect 路徑
 * 仍有自己的副本，待後續批次統一。
 */
export const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";
