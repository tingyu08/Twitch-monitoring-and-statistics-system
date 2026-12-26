/**
 * Chart Loading UI Component
 *
 * 共用的圖表載入、錯誤、空狀態 UI
 */
import { useTranslations } from "next-intl";

import { claimAlertSlot } from "@/lib/alertSlot";

interface ChartLoadingProps {
  message?: string;
  // ABQ：dynamic chunk fallback 與資料載入狀態共用此元件，高度須對齊
  // 圖表首次 render 的高度避免 CLS；預設 300 為多數圖表高度，
  // 呼叫端以 className 覆寫（可含 theme-card 等卡片外觀）。
  className?: string;
}

// ACR：深色 token 以 theme-card（white/10 疊 body via #581c87）為
// 最差底實算——gray-400 僅 3.25、red-400 2.94、red-300 4.43（標題
// 非大字）皆不過 AA，改 gray-300（5.74）/red-200（5.84）；revenue
// 寫死深底與 dialog 底較寬鬆。淺色 gray-600/red-700 過不改。
export function ChartLoading({ message, className = "h-[300px]" }: ChartLoadingProps) {
  const t = useTranslations("streamer.charts.states");
  return (
    <div className={`flex items-center justify-center ${className}`}>
      <div className="flex flex-col items-center gap-3">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-500"></div>
        <p className="text-sm text-gray-600 dark:text-gray-300">{message || t("loading")}</p>
      </div>
    </div>
  );
}

interface ChartErrorProps {
  error: string;
  onRetry?: () => void;
}

export function ChartError({ error, onRetry }: ChartErrorProps) {
  const t = useTranslations("streamer.charts.states");
  // ACF：與 chunk/render 錯誤卡共用 alert 槽位（見 alertSlot），
  // 多圖同時 API 失敗只播報一張，不再每張硬編 role="alert"。
  return (
    <div ref={claimAlertSlot} className="flex flex-col items-center justify-center h-[300px] px-4">
      <div className="text-5xl mb-4">⚠️</div>
      <p className="text-base sm:text-lg font-medium text-red-700 dark:text-red-200 mb-2">
        {t("errorTitle")}
      </p>
      <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-300 text-center mb-4">
        {error}
      </p>
      {onRetry && (
        <button
          onClick={() => onRetry()}
          className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm transition-colors"
        >
          {t("retry")}
        </button>
      )}
    </div>
  );
}

interface ChartEmptyProps {
  emoji?: string;
  title?: string;
  description: string;
  hint?: string;
  actionButton?: {
    label: string;
    onClick: () => void;
    isLoading?: boolean;
  };
}

export function ChartEmpty({
  emoji = "📊",
  title,
  description,
  hint,
  actionButton,
}: ChartEmptyProps) {
  const t = useTranslations("streamer.charts.states");
  return (
    <div className="flex flex-col items-center justify-center h-[300px] text-gray-600 dark:text-gray-300 px-4">
      <div className="text-5xl mb-4">{emoji}</div>
      <p className="text-base sm:text-lg font-medium mb-2">{title || t("emptyTitle")}</p>
      <p className="text-xs sm:text-sm text-center">{description}</p>
      {hint && <p className="text-xs mt-2">{hint}</p>}
      {actionButton && (
        <button
          onClick={actionButton.onClick}
          disabled={actionButton.isLoading}
          className="mt-4 px-4 py-2 bg-purple-600 hover:bg-purple-700 disabled:bg-gray-600 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
        >
          {actionButton.isLoading ? (
            <>
              <svg
                className="animate-spin h-4 w-4"
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
              >
                <circle
                  className="opacity-25"
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="currentColor"
                  strokeWidth="4"
                ></circle>
                <path
                  className="opacity-75"
                  fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                ></path>
              </svg>
              <span>{t("syncing")}</span>
            </>
          ) : (
            actionButton.label
          )}
        </button>
      )}
    </div>
  );
}

interface ChartDataLimitedBannerProps {
  currentDays: number;
  minDays: number;
  onSync?: () => void;
  isSyncing?: boolean;
}

export function ChartDataLimitedBanner({
  currentDays,
  minDays,
  onSync,
  isSyncing = false,
}: ChartDataLimitedBannerProps) {
  const t = useTranslations("streamer.charts.states");
  return (
    <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-300 dark:border-yellow-600/50 rounded-lg p-4 mb-4">
      <div className="flex items-start gap-3">
        <span className="text-2xl">⚠️</span>
        <div className="flex-1">
          <h3 className="font-semibold text-yellow-800 dark:text-yellow-400">{t("comingSoon")}</h3>
          <p className="text-sm text-gray-700 dark:text-gray-300 mt-1">
            {t("limitedData", { current: currentDays, min: minDays })}
          </p>
          {onSync && (
            <button
              onClick={onSync}
              disabled={isSyncing}
              className="mt-3 px-4 py-2 bg-yellow-700 hover:bg-yellow-800 disabled:bg-gray-600 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
            >
              {isSyncing ? (
                <>
                  <svg
                    className="animate-spin h-4 w-4"
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                    ></circle>
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    ></path>
                  </svg>
                  <span>{t("syncing")}</span>
                </>
              ) : (
                t("syncNow")
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
