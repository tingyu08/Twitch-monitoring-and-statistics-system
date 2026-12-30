"use client";

import { useLocale, useTranslations } from "next-intl";

// 原本純英文硬寫。改用 next-intl 翻譯；
// 未匹配網址由 [...rest] 頁呼叫 notFound() 才會進到這裡
// （同層 layout 自己丟的 notFound 接不到同層 not-found）。
// 回首頁須用一般 <a>：本檔在每個 [locale] 路由的首載內，用 next/link
// 會讓每一頁都多載它的執行期（未壓縮約 8KB）。
export default function NotFound() {
  const t = useTranslations("error");
  const locale = useLocale();

  return (
    <main className="min-h-screen flex items-center justify-center bg-gray-900">
      {/* 補 main 地標（原 div，版面不變） */}
      <div className="text-center">
        <h1 className="text-6xl font-bold text-white mb-4">404</h1>
        <p className="text-xl text-gray-400 mb-2">{t("notFoundTitle")}</p>
        <p className="text-gray-400 mb-8">{t("notFoundDescription")}</p>
        <a
          href={`/${locale}`}
          className="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors"
        >
          {t("home")}
        </a>
      </div>
    </main>
  );
}
