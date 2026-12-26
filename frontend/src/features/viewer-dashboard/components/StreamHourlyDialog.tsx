"use client";

import { useEffect, useState, useRef } from "react";
import { AreaChart, Area, XAxis, YAxis, Tooltip } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { useLocale, useTranslations } from "next-intl";
import { DialogPanel } from "@/components/ui/DialogPanel";
import { viewerApi, type HourlyViewerStat } from "@/lib/api/viewer";
import { parseDateOrNull } from "@/lib/utils/format-date";
import { X } from "lucide-react";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channelId: string;
  date: string | null;
  /** 第 6 輪審查 BO N1：以場次 id 查詢；缺少時（舊快取資料）退回 date */
  sessionId?: string | null;
  title: string | null;
}

export function StreamHourlyDialog({
  open,
  onOpenChange,
  channelId,
  date,
  sessionId,
  title,
}: Props) {
  const t = useTranslations();
  const locale = useLocale();
  const [data, setData] = useState<HourlyViewerStat[]>([]);
  const [loading, setLoading] = useState(false);
  // 第 6 輪審查 CF：API 失敗改拋錯，這裡顯示錯誤與重試，而不是「無詳細分析資料」
  const [error, setError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open || !channelId || (!sessionId && !date)) {
      return;
    }
    // 第 6 輪審查 BO N2：切換場次時先清掉上一場資料，並以 cancelled 旗標丟棄
    // 過期回應，避免較慢的舊請求覆蓋新場次的圖表或提前關掉 loading。
    let cancelled = false;
    setData([]);
    setError(false);
    setLoading(true);
    viewerApi
      .getChannelStreamHourlyStats(channelId, sessionId ? { sessionId } : { date })
      .then((res) => {
        if (!cancelled) setData(res || []);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, channelId, date, sessionId, retryToken]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <DialogPanel
        ariaLabel={t("charts.hourlyAnalysis")}
        onClose={() => onOpenChange(false)}
        initialFocusRef={closeButtonRef}
        className="relative w-full max-w-2xl bg-white dark:bg-[#1a1b26] rounded-2xl shadow-2xl p-6 border border-gray-200 dark:border-gray-800 animate-in zoom-in-95 duration-200"
      >
        <button
          ref={closeButtonRef}
          aria-label={t("common.close")}
          onClick={() => onOpenChange(false)}
          className="absolute right-4 top-4 p-2 rounded-full hover:bg-gray-100 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-5 h-5 text-gray-500" />
        </button>

        <div className="mb-6">
          <h2 className="text-xl font-bold theme-text-primary mb-1">
            {/* 第 6 輪審查 LN：date 是 UTC ISO 字串，標題以本地時間格式化，
                不直接顯示原始字串（日期會差一天） */}
            {(() => {
              const parsed = parseDateOrNull(date);
              // ADJ：壞字串原印 Invalid Date；fallback 比照 date 為
              // null 時的空字串，不用 "-"（會變「- 每小時分析」）。
              return parsed
                ? parsed.toLocaleString(locale, {
                    dateStyle: "medium",
                    ...(date?.includes("T")
                      ? { timeStyle: "short" as const }
                      : { timeZone: "UTC" }),
                  })
                : "";
            })()}{" "}
            {t("charts.hourlyAnalysis")}
          </h2>
          <p className="theme-text-secondary text-sm line-clamp-2 pr-8">{title}</p>
        </div>

        <div className="py-2">
          {loading ? (
            <div className="h-[300px] flex items-center justify-center">
              <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-purple-600"></div>
            </div>
          ) : error ? (
            <div
              role="alert"
              className="h-[300px] flex flex-col items-center justify-center gap-3 text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-black/20 rounded-xl border border-dashed border-gray-200 dark:border-white/10"
            >
              <p>{t("charts.hourlyLoadFailed")}</p>
              <button
                type="button"
                onClick={() => setRetryToken((n) => n + 1)}
                className="px-3 py-1.5 rounded-md text-sm font-medium bg-purple-600 text-white hover:bg-purple-700"
              >
                {t("common.retry")}
              </button>
            </div>
          ) : data.length > 0 ? (
            <HourlyAreaChart data={data} viewersLabel={t("charts.viewers")} />
          ) : (
            <div className="h-[300px] flex items-center justify-center text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-black/20 rounded-xl border border-dashed border-gray-200 dark:border-white/10">
              {t("charts.noHourlyData")}
            </div>
          )}
        </div>
      </DialogPanel>
    </div>
  );
}

// 第 6 輪審查 AAN：成功分支圖表抽出，主函式降至行數基準內、
// 移除 eslint 上限表該列。JSX 與原分支逐字相同。
function HourlyAreaChart({
  data,
  viewersLabel,
}: {
  data: HourlyViewerStat[];
  viewersLabel: string;
}) {
  return (
    <div className="h-[300px] w-full text-gray-600 dark:text-gray-300">
      <SafeResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="colorViewers" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#8b5cf6" stopOpacity={0.5} />
              <stop offset="95%" stopColor="#8b5cf6" stopOpacity={0} />
            </linearGradient>
          </defs>
          <XAxis
            dataKey="timestamp"
            tick={{ fill: "currentColor", fontSize: 11 }}
            tickMargin={10}
            tickFormatter={(timestamp) => {
              // ADJ：hourly 守衛只驗物件陣列，timestamp 非字串時
              // new Date(null) 是 1970 假時刻、壞字串印 NaN:00。
              const date = parseDateOrNull(timestamp);
              return date ? `${date.getHours().toString().padStart(2, "0")}:00` : "";
            }}
          />
          <YAxis
            tick={{ fill: "currentColor", fontSize: 11 }}
            tickFormatter={(val) => (val >= 1000 ? `${(val / 1000).toFixed(1)}k` : val)}
            width={40}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#1f2937",
              borderColor: "#374151",
              color: "#fff",
              borderRadius: "8px",
              boxShadow: "0 10px 15px -3px rgba(0, 0, 0, 0.1)",
            }}
            itemStyle={{ color: "#fff" }}
            cursor={{
              stroke: "#8b5cf6",
              strokeWidth: 1,
              strokeDasharray: "4 4",
            }}
            formatter={(value) => [((value as number) ?? 0).toLocaleString(), viewersLabel]}
          />
          <Area
            type="monotone"
            dataKey="viewers"
            stroke="#8b5cf6"
            strokeWidth={3}
            fillOpacity={1}
            fill="url(#colorViewers)"
          />
        </AreaChart>
      </SafeResponsiveContainer>
    </div>
  );
}
