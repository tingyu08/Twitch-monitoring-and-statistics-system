"use client";

import { useEffect } from "react";

// 第 6 輪審查 DW O4：Next.js 只認 app 根目錄的 global-error；原 [locale]/global-error
// 是死檔，已刪除並把其中的 dev 診斷併到這裡。production 顯示 digest、不顯示 message。
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (process.env.NODE_ENV === "development") {
      console.error("[Global Error Boundary]", error);
    }
  }, [error]);

  return (
    <html>
      <body className="min-h-screen flex items-center justify-center bg-gray-900">
        <div className="text-center">
          <h1 className="text-6xl font-bold text-white mb-4">500</h1>
          <p className="text-xl text-gray-400 mb-8">Something went wrong</p>
          {process.env.NODE_ENV === "development" && (
            <p className="text-sm font-mono text-red-300 break-all mb-4">{error.message}</p>
          )}
          {error.digest && (
            <p className="text-xs text-gray-400 break-all mb-8">Error ID: {error.digest}</p>
          )}
          <button
            onClick={() => reset()}
            className="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors"
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
