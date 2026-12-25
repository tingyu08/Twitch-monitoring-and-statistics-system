import { createThrottledWarn, type ThrottledWarn } from "./throttled-warn";

/**
 * 第 6 輪審查 ABA（AAV 殘餘）：前端 next/image 白名單
 * （frontend/image-hosts.js）只鎖已知樣本，Twitch 日後換圖片 host 時
 * 縮圖/頭像會被 optimizer 擋下靜默壞圖。後端在圖片 URL 攝入點
 * （helix 使用者映射、登入 profile_image_url、videos/clips 同步、
 * searchGames box art）對不符合白名單的 URL 記 warn，讓換 host 在
 * log 裡查得到；行為不變、只加 log。
 *
 * 已知清單是 frontend 白名單扣掉 ui-avatars.com 後的鏡像：ui-avatars
 * 是前後端字面量 fallback，不會從 Twitch 攝入點進來。兩邊一致由
 * __tests__/image-host-warn.test.ts 跨讀 frontend/image-hosts.js 鎖住，
 * 改白名單時兩邊都要改（也會觸發後端重新部署）。
 * 只比對 https + hostname：前端 Twitch 各 host pathname 皆 /**；
 * 一致性測試會在前端收緊路徑/加 port/search/萬用字元時轉紅，
 * 提醒同步調整這裡的比對邏輯。
 */
export const TWITCH_IMAGE_HOSTS: ReadonlySet<string> = new Set([
  "static-cdn.jtvnw.net",
  "vod-secure.twitch.tv",
  "clips-media-assets2.twitch.tv",
  "clips-media-assets.twitch.tv",
]);

export type ImageHostKind = "avatar" | "videoThumbnail" | "clipThumbnail" | "boxArt";

// 同步多為每小時一輪，24 小時窗讓同一未知 host 每天最多一筆。
const WARN_WINDOW_MS = 24 * 60 * 60 * 1000;
// 不同 kind+origin 的節流器上限；超過共用 overflow 節流器，
// 同時限制記憶體與 log 量（清最舊只限記憶體、log 仍會灌）。
const MAX_WARN_KEYS = 20;

const MESSAGE =
  "圖片 URL 不符合前端白名單（frontend/image-hosts.js），" +
  "next/image 會擋下造成壞圖，請確認是否需新增 host";

export function createImageHostWarner(
  now: () => number = Date.now
): (kind: ImageHostKind, url: unknown) => void {
  const warners = new Map<string, ThrottledWarn>();

  return (kind, url) => {
    // 絕不能丟錯：呼叫點在登入/同步/searchGames 路徑上，
    // warn 失敗不可讓主流程失敗。
    try {
      if (typeof url !== "string" || url === "") return;
      let origin: string;
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" && TWITCH_IMAGE_HOSTS.has(parsed.hostname)) {
          return;
        }
        // 只記 protocol+host，不記帳密/path/query（可能含簽名參數）。
        origin = `${parsed.protocol}//${parsed.host}`;
      } catch {
        origin = "unparseable";
      }
      const id = `${kind}|${origin}`;
      const key = warners.has(id) || warners.size < MAX_WARN_KEYS ? id : "overflow";
      let warn = warners.get(key);
      if (!warn) {
        warn = createThrottledWarn("ImageHost", MESSAGE, WARN_WINDOW_MS, now);
        warners.set(key, warn);
      }
      warn(`kind=${kind} origin=${origin}`);
    } catch {
      // 吞掉：log 本身失敗不影響主流程。
    }
  };
}

export const warnUnknownImageHost = createImageHostWarner();
