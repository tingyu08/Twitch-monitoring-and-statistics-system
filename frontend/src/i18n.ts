import { notFound } from "next/navigation";
import { getRequestConfig } from "next-intl/server";

// 語系常數在 i18n-locales（client 元件只匯入那份，避免翻譯檔
// 被打進 client chunk）；此處轉出口維持既有匯入路徑。
export { locales, defaultLocale, type Locale } from "./i18n-locales";
import { locales, defaultLocale, type Locale } from "./i18n-locales";

export default getRequestConfig(async ({ requestLocale }) => {
  // 取得請求的語言
  let locale = await requestLocale;

  // 驗證 locale 是否有效
  if (!locale || !locales.includes(locale as Locale)) {
    locale = defaultLocale;
  }

  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
