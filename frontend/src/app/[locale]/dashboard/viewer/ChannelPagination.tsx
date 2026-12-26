import React from "react";

// 第 6 輪審查 ZV：自 viewer/page.tsx 抽出，JSX 與文案不變。
// ABO：目前頁碼鈕以 aria-current="page" 標示，不只靠紫底顏色（導覽語意、非 toggle，不用 aria-pressed）。
// ACR：深色 purple-300 hover 底 white/20 僅 3.61、省略號
// purple-300/50 疊 body 2.64，改 purple-200（hover 4.69）。
export function ChannelPagination({
  t,
  totalPages,
  effectivePage,
  onPageChange,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  totalPages: number;
  effectivePage: number;
  onPageChange: (page: number) => void;
}) {
  return totalPages > 1 ? (
    <div className="mt-8 flex justify-center items-center gap-2">
      <button
        type="button"
        onClick={() => onPageChange(effectivePage - 1)}
        disabled={effectivePage === 1}
        className="px-4 py-2 rounded-lg bg-white/50 dark:bg-white/10 hover:bg-white/80 dark:hover:bg-white/20 text-sm text-purple-800 dark:text-purple-200 transition-colors border border-purple-200 dark:border-white/10 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        ← {t("viewer.prevPage")}
      </button>

      <div className="flex gap-1">
        {Array.from({ length: totalPages }, (_, i) => i + 1)
          .filter((page) => {
            // 顯示前3頁、後3頁、當前頁附近3頁
            if (page <= 3) return true;
            if (page >= totalPages - 2) return true;
            if (Math.abs(page - effectivePage) <= 1) return true;
            return false;
          })
          .map((page, index, arr) => (
            <React.Fragment key={page}>
              {index > 0 && arr[index - 1] !== page - 1 && (
                <span className="px-2 text-purple-700 dark:text-purple-200">...</span>
              )}
              <button
                type="button"
                onClick={() => onPageChange(page)}
                aria-current={effectivePage === page ? "page" : undefined}
                className={`w-10 h-10 rounded-lg text-sm font-medium transition-all ${
                  effectivePage === page
                    ? "bg-purple-600 text-white shadow-lg shadow-purple-900/30"
                    : "bg-white/50 dark:bg-white/10 text-purple-800 dark:text-purple-200 hover:bg-white/80 dark:hover:bg-white/20 border border-purple-200 dark:border-white/10"
                }`}
              >
                {page}
              </button>
            </React.Fragment>
          ))}
      </div>

      <button
        type="button"
        onClick={() => onPageChange(effectivePage + 1)}
        disabled={effectivePage === totalPages}
        className="px-4 py-2 rounded-lg bg-white/50 dark:bg-white/10 hover:bg-white/80 dark:hover:bg-white/20 text-sm text-purple-800 dark:text-purple-200 transition-colors border border-purple-200 dark:border-white/10 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {t("viewer.nextPage")} →
      </button>
    </div>
  ) : null;
}
