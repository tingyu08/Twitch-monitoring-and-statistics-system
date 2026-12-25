"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

// 第 6 輪審查 VV（ERR-4）：原本純英文硬寫。改用 next-intl 翻譯；
// 未匹配網址由 [...rest] 頁呼叫 notFound() 才會進到這裡
// （同層 layout 自己丟的 notFound 接不到同層 not-found）。
export default function NotFound() {
  const t = useTranslations("error");
  const locale = useLocale();

  return (
    <main className="min-h-screen flex items-center justify-center bg-gray-900">
      {/* ZZ：補 main 地標（原 div，版面不變） */}
      <div className="text-center">
        <h1 className="text-6xl font-bold text-white mb-4">404</h1>
        <p className="text-xl text-gray-400 mb-2">{t("notFoundTitle")}</p>
        <p className="text-gray-500 mb-8">{t("notFoundDescription")}</p>
        <Link
          href={`/${locale}`}
          className="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors"
        >
          {t("home")}
        </Link>
      </div>
    </main>
  );
}
