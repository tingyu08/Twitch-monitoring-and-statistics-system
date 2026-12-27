import { usePathname, useParams } from "next/navigation";
import { locales, type Locale } from "@/i18n-locales";
import { Globe } from "lucide-react";
import { useTranslations } from "next-intl";

import { replacePage } from "@/lib/reload-page";

const localeNames: Record<Locale, string> = {
  "zh-TW": "繁體中文",
  en: "English",
};

/**
 * 組切換語言的目標網址：一律帶目標語系前綴（含預設語系）。
 * 預設語系帶前綴時 middleware 會轉址回無前綴路徑，並在該
 * document 回應寫入 NEXT_LOCALE cookie；若直接導向無前綴
 * 路徑，middleware 只能依舊 cookie 或 Accept-Language 判定，
 * 英文瀏覽器選繁中就會被轉回英文。query/hash 保留，避免
 * 切換語言時登入錯誤訊息之類的參數消失。
 */
export function buildLocaleSwitchTarget(
  pathname: string,
  nextLocale: Locale,
  search: string,
  hash: string
): string {
  const prefixPattern = new RegExp(`^/(?:${locales.join("|")})(?=/|$)`);
  const barePath = pathname.replace(prefixPattern, "") || "/";
  const path = barePath === "/" ? `/${nextLocale}` : `/${nextLocale}${barePath}`;
  return `${path}${search}${hash}`;
}

export default function LocaleSwitcher() {
  const t = useTranslations("common");
  const pathname = usePathname();
  const params = useParams();

  // 取得當前的 locale
  const currentLocale = (params.locale as string) || "zh-TW";

  const handleChange = (nextLocale: Locale) => {
    // 整頁導覽讓 middleware 寫入語言 cookie，選擇才會留存到
    // 後續無前綴連結；理由見 lib/reload-page 的 replacePage。
    replacePage(
      buildLocaleSwitchTarget(
        pathname ?? "/",
        nextLocale,
        window.location.search,
        window.location.hash
      )
    );
  };

  return (
    <div className="relative">
      <Globe className="absolute left-2 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none theme-text-secondary" />
      <select
        value={currentLocale}
        onChange={(e) => handleChange(e.target.value as Locale)}
        className="appearance-none bg-white/10 dark:bg-white/5 border border-purple-200 dark:border-white/10 rounded-lg py-1.5 pl-8 pr-8 text-sm theme-text-primary focus:outline-none focus:ring-2 focus:ring-purple-500 cursor-pointer"
        aria-label={t("switchLanguage")}
      >
        {locales.map((loc) => (
          <option
            key={loc}
            value={loc}
            className="bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
          >
            {localeNames[loc]}
          </option>
        ))}
      </select>
      {/* 下拉箭頭 */}
      <svg
        className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none theme-text-secondary"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
      </svg>
    </div>
  );
}
