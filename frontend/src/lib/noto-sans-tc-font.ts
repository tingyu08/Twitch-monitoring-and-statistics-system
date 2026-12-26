import { Noto_Sans_TC } from "next/font/google";

// 中文字型延後載入：unicode-range 切片的 @font-face 宣告約
// 103KB raw / gzip 37KB，靜態掛在 root layout 時每頁首訪都要
// render-blocking 載入這份 CSS（woff2 切片本身 preload:false、
// display:swap，本就不是首繪必需）。本模組只被
// NotoSansTcFontLoader 以動態 import 載入，字型 CSS 改為
// hydration 後才下載的 lazy chunk；總下載量不變，移出的是
// 首繪關鍵路徑。載入完成前 --font-noto-sans-tc 用 globals.css
// 的系統字型堆疊預設值，載入後 variable class 覆蓋之。
// 不指定 weight 用 variable font（100–900）：舊寫法 400/700
// 兩組切片宣告 206KB raw，variable 只剩一組約減半。
export const notoSansTC = Noto_Sans_TC({
  subsets: ["latin"],
  variable: "--font-noto-sans-tc",
  display: "swap",
  preload: false,
});
