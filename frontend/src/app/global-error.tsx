"use client";

import { useEffect } from "react";

import { reloadPage } from "@/lib/reload-page";
import { reportClientError } from "@/lib/report-client-error";

// 第 6 輪審查 DW O4：Next.js 只認 app 根目錄的 global-error；原 [locale]/global-error
// 是死檔，已刪除並把其中的 dev 診斷併到這裡。production 顯示 digest、不顯示 message。
// VV（ERR-1/ERR-4）：production 回報到第一方後端端點；此檔在 i18n provider
// 之外，比照 auth/error 依 NEXT_LOCALE cookie 選語言（預設 zh-TW）。
// ACB：按鈕一律整頁 reload、不呼叫 reset（理由同 [locale]/error：
// chunk 失敗 reset 無效、一般錯誤子樹已卸載）。reset 保留在 props
// 型別（Next 會傳）但不解構。
export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (process.env.NODE_ENV === "development") {
      console.error("[Global Error Boundary]", error);
    }
    reportClientError(error, "global");
  }, [error]);

  const isEn =
    typeof document !== "undefined" && /(?:^|;\s*)NEXT_LOCALE=en(?:;|$)/.test(document.cookie);
  const text = isEn
    ? { title: "Something went wrong", retry: "Refresh" }
    : { title: "發生錯誤，請稍後再試", retry: "重新整理" };

  return (
    <html lang={isEn ? "en" : "zh-TW"}>
      <body className="min-h-screen flex items-center justify-center bg-gray-900">
        {/* ZZ：補 main 地標（原 div，版面不變） */}
        <main className="text-center">
          <h1 className="text-6xl font-bold text-white mb-4">500</h1>
          <p className="text-xl text-gray-400 mb-8">{text.title}</p>
          {process.env.NODE_ENV === "development" && (
            <p className="text-sm font-mono text-red-300 break-all mb-4">{error.message}</p>
          )}
          {error.digest && (
            <p className="text-xs text-gray-400 break-all mb-8">Error ID: {error.digest}</p>
          )}
          <button
            onClick={reloadPage}
            className="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors"
          >
            {text.retry}
          </button>
        </main>
      </body>
    </html>
  );
}
