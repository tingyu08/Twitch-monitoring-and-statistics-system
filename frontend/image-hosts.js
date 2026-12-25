// 第 6 輪審查 AAV：next/image 遠端圖片白名單集中在此（比照 csp.js），
// next.config.mjs 與測試共用同一份，測試用 Next 真 matcher 對照實際
// 圖片來源樣本（src/lib/__tests__/image-hosts.test.ts）。
//
// 盤點（next/image 使用檔與每處 src 欄位清單在 image-hosts.test.ts 逐處
// 對照，圖片欄位皆來自後端轉手的 Helix 資料）：
// - avatar（profile_image_url）：static-cdn.jtvnw.net/jtv_user_pictures/*
//   與 user-default-pictures-uv/*（repo e2e/seed fixture）
// - 遊戲 box art（box_art_url）：static-cdn.jtvnw.net/ttv-boxart/*
//   （Twitch Get Games 文件範例）
// - VOD 縮圖（videos thumbnail_url）：vod-secure.twitch.tv（commit
//   28487de6 因 VOD 縮圖載入錯誤加入，處理中占位圖也在此 host）與
//   static-cdn.jtvnw.net/cf_vods/*
// - 剪輯縮圖（clips thumbnail_url）：clips-media-assets2.twitch.tv
//   （現行格式 /<id>/...-preview-*.jpg）；clips-media-assets.twitch.tv
//   為 Twitch 官方 Get Clips 文件範例的舊格式，未經實際資料證實，
//   因漏加代價是靜默壞圖而一併放行。AAV 前兩者皆缺，剪輯縮圖被
//   optimizer 擋下。
// - 無頭像 fallback：ui-avatars.com/api/?name=...（前後端字面量皆此路徑）
//
// Twitch 各 host 路徑含不可預測 id 段，pathname 維持 /**（收緊會重演
// 本次靜默壞圖）；hostname 精確比對已是最小範圍，不用萬用字元。
// 後端 backend/src/utils/image-host-warn.ts 有扣掉 ui-avatars 的鏡像清單，
// 同步時對不在白名單的圖片 host 記 warn；改這裡要同步改後端（一致性測試
// 在 backend/src/utils/__tests__/image-host-warn.test.ts，會觸發後端部署）。
// ui-avatars 只有 /api/ 一條路徑，收緊為精確 pathname；不可加
// search: ""，那會擋掉所有帶 query 的 fallback 網址。
const remotePatterns = [
  {
    protocol: "https",
    hostname: "static-cdn.jtvnw.net",
    pathname: "/**",
  },
  {
    protocol: "https",
    hostname: "ui-avatars.com",
    pathname: "/api/",
  },
  {
    protocol: "https",
    hostname: "vod-secure.twitch.tv",
    pathname: "/**",
  },
  {
    protocol: "https",
    hostname: "clips-media-assets2.twitch.tv",
    pathname: "/**",
  },
  {
    protocol: "https",
    hostname: "clips-media-assets.twitch.tv",
    pathname: "/**",
  },
];

module.exports = { remotePatterns };
