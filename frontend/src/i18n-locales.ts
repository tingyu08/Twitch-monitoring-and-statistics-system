// 語系常數獨立成模組：client 元件（LocaleSwitcher）只需要這份清單，
// 若從 i18n.ts 匯入會連帶把 getRequestConfig 的 messages 動態匯入
// 打進 client chunk（en/zh-TW 翻譯檔各一份、瀏覽器永不載入，
// 只灌大 bundle 總量）。i18n.ts 轉出口維持既有匯入路徑。
export const locales = ["zh-TW", "en"] as const;
export type Locale = (typeof locales)[number];

// 預設語言
export const defaultLocale: Locale = "zh-TW";
