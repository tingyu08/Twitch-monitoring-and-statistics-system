"use client";

import React from "react";
import { ChevronDown } from "lucide-react";
import type { HeatmapCell } from "@/lib/api/streamer";
import { useTranslations } from "next-intl";

interface HeatmapChartProps {
  data: HeatmapCell[];
  range?: "7d" | "30d" | "90d";
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);
// 顯示順序為週一至週日（dayOfWeek 0 為週日），與 DAYS 文案陣列同序
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const BASE_LEGEND_BINS = [0, 0.2, 0.4, 0.6, 0.8, 1] as const;
const BIN_COLORS = [
  "#1f2937", // 0
  "#2b4f78", // <= bin1
  "#32669a", // <= bin2
  "#3a7ebe", // <= bin3
  "#4296df", // <= bin4
  "#4aafff", // <= bin5
  "#66beff", // > bin5
] as const;

const formatBinLabel = (value: number) => {
  if (Number.isInteger(value)) {
    return `${value}`;
  }

  return value.toFixed(1);
};

// 時區轉換/級距顏色/摘要統計抽模組層純函式（不收 t、
// 由元件組文案，比照 revenueAggregates 慣例），主函式降至 150 行基準以下。
function toLocalCells(data: HeatmapCell[]): HeatmapCell[] {
  // 取得本地時區偏移 (小時)，例如 TW 為 +8
  const offsetHours = -(new Date().getTimezoneOffset() / 60);

  return data.map((cell) => {
    // 先四捨五入再處理跨日。半小時時區（如印度 +5.5）
    // 若先 wrap 再 round，18 + 5.5 = 23.5 會 round 成 24，落在不存在的
    // 第 24 格而整格消失。dayOfWeek 為 0(Sun) - 6(Sat)。
    const shiftedHour = Math.round(cell.hour + offsetHours);
    const dayShift = Math.floor(shiftedHour / 24);
    const newHour = shiftedHour - dayShift * 24;
    const newDay = (((cell.dayOfWeek + dayShift) % 7) + 7) % 7;

    return {
      ...cell,
      hour: newHour,
      dayOfWeek: newDay,
    };
  });
}

function getBinColor(hours: number, legendBins: number[]): string {
  if (hours <= 0) return BIN_COLORS[0];

  for (let idx = 1; idx < legendBins.length; idx += 1) {
    const bin = legendBins[idx];
    if (bin !== undefined && hours <= bin) {
      return BIN_COLORS[idx] ?? BIN_COLORS[6];
    }
  }

  return BIN_COLORS[6];
}

interface HeatmapSummary {
  totalHours: number;
  peak: { day: number; hour: number; value: number } | null;
}

/** 空資料回 null；peak 為單格最大值（非同格累加），全零時 peak 為 null。 */
function summarizeHeatmap(localData: HeatmapCell[]): HeatmapSummary | null {
  if (!localData || localData.length === 0) return null;
  const totalHours = localData.reduce((sum, d) => sum + d.value, 0);
  // 找出最活躍的時段
  let maxHourData = { day: 0, hour: 0, value: 0 };
  localData.forEach((cell) => {
    if (cell.value > maxHourData.value) {
      maxHourData = {
        day: cell.dayOfWeek,
        hour: cell.hour,
        value: cell.value,
      };
    }
  });
  return {
    totalHours,
    peak:
      maxHourData.value > 0
        ? { day: maxHourData.day, hour: maxHourData.hour, value: maxHourData.value }
        : null,
  };
}

interface HeatmapHoursTableProps {
  days: string[];
  hoursByCell: Map<string, number>;
}

// 色塊圖的每格時數只在滑鼠提示裡，且 role="img" 的子孫不會暴露給報讀；
// 觸控、鍵盤與報讀改從這張表格取得相同數值。必須放在 figure 之外，
// 否則按鈕與表格同樣會被 role="img" 遮掉。
function HeatmapHoursTable({ days, hoursByCell }: HeatmapHoursTableProps) {
  const t = useTranslations("streamer.charts.heatmap");
  const [isOpen, setIsOpen] = React.useState(false);
  const tableId = React.useId();

  return (
    <div className="mt-2 text-xs text-gray-600 dark:text-gray-300">
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        aria-controls={tableId}
        className="flex items-center gap-1 py-2 hover:text-gray-900 dark:hover:text-white"
      >
        {t("tableToggle")}
        <ChevronDown
          aria-hidden="true"
          className={`w-4 h-4 transition-transform ${isOpen ? "rotate-180" : ""}`}
        />
      </button>

      {isOpen && (
        <table id={tableId} className="w-full mt-2 border-collapse text-center tabular-nums">
          <caption className="mb-2 text-left">{t("tableCaption")}</caption>
          <thead>
            <tr>
              <th scope="col" className="py-1 font-medium">
                {t("tableHour")}
              </th>
              {days.map((day) => (
                <th key={day} scope="col" className="py-1 font-medium">
                  {day}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {HOURS.map((hour) => (
              <tr key={hour} className="border-t border-gray-200 dark:border-gray-700">
                <th scope="row" className="py-1 font-medium">
                  {`${hour}:00`}
                </th>
                {DAY_ORDER.map((dayOfWeek) => (
                  <td key={dayOfWeek} className="py-1">
                    {(hoursByCell.get(`${dayOfWeek}-${hour}`) || 0).toFixed(1)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function HeatmapChart({ data, range = "30d" }: HeatmapChartProps) {
  const t = useTranslations("streamer.charts.heatmap");

  const DAYS = [
    t("days.mon"),
    t("days.tue"),
    t("days.wed"),
    t("days.thu"),
    t("days.fri"),
    t("days.sat"),
    t("days.sun"),
  ];

  // 處理時區轉換 (UTC -> 本地時間)
  const localData = React.useMemo(() => toLocalCells(data), [data]);

  const dataMap = new Map<string, number>();
  localData.forEach((cell) => {
    const key = `${cell.dayOfWeek}-${cell.hour}`;
    // 如果轉換後多個時段重疊到同一小時 (罕見)，累加數值？
    // Heatmap 主要是顯示「有開台的時間」，如果原本是 hour duration，累加是對的。
    const current = dataMap.get(key) || 0;
    dataMap.set(key, current + cell.value);
  });

  const binMultiplier = range === "7d" ? 1 : range === "30d" ? 4 : 12;
  const legendBins = React.useMemo(
    () => BASE_LEGEND_BINS.map((value) => Number((value * binMultiplier).toFixed(1))),
    [binMultiplier]
  );

  // 固定絕對級距，不再依資料自動縮放
  const legendItems = React.useMemo(
    () =>
      legendBins.map((value, idx) => ({
        key: `${value}`,
        value,
        label: formatBinLabel(value),
        isZero: idx === 0,
      })),
    [legendBins]
  );

  // 固定絕對級距，不再依資料自動縮放（顏色查表見 getBinColor）
  const getColor = (hours: number) => getBinColor(hours, legendBins);

  // 為螢幕閱讀器生成資料摘要
  const generateDataSummary = () => {
    const summary = summarizeHeatmap(localData);
    if (!summary) return t("noData");
    const peakInfo = summary.peak
      ? t("peak", {
          day: DAYS[summary.peak.day === 0 ? 6 : summary.peak.day - 1] ?? "",
          hour: summary.peak.hour,
          hours: summary.peak.value.toFixed(1),
        })
      : "";
    return t("total", { hours: summary.totalHours.toFixed(1) }) + peakInfo;
  };

  return (
    <>
      <figure
        className="w-full overflow-x-auto"
        role="img"
        aria-label={t("ariaLabel", { summary: generateDataSummary() })}
      >
        <div className="min-w-[600px] md:min-w-0">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300" id="heatmap-title">
              {t("title")}
            </h3>
            <div
              className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300"
              aria-hidden="true"
            >
              {legendItems.map((item) => {
                return (
                  <div key={item.key} className="flex items-center gap-1">
                    <div
                      className="w-4 h-4 rounded"
                      style={{ backgroundColor: item.isZero ? "#1f2937" : getColor(item.value) }}
                    ></div>
                    <span>{item.label}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-[auto_repeat(24,1fr)] gap-1">
            <div className="h-8"></div>

            {HOURS.map((hour) => (
              <div
                key={hour}
                className="text-xs text-gray-600 dark:text-gray-300 text-center flex items-center justify-center h-8"
              >
                {hour}
              </div>
            ))}

            {DAY_ORDER.map((dayOfWeek, dayIndex) => (
              <React.Fragment key={`row-${dayOfWeek}`}>
                <div className="text-xs text-gray-600 dark:text-gray-300 flex items-center justify-end pr-2 h-8">
                  {DAYS[dayIndex]}
                </div>

                {HOURS.map((hour) => {
                  const key = `${dayOfWeek}-${hour}`;
                  const hours = dataMap.get(key) || 0;
                  const color = getColor(hours);

                  return (
                    <div
                      key={`${dayOfWeek}-${hour}`}
                      className="heatmap-cell h-8 rounded hover:ring-2 hover:ring-blue-400 cursor-pointer transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-300 ease-in-out hover:scale-105"
                      style={
                        {
                          backgroundColor: color,
                          "--heatmap-delay": `${(dayIndex * 24 + hour) * 10}ms`,
                        } as React.CSSProperties
                      }
                      title={t("cellTooltip", {
                        day: DAYS[dayIndex] ?? "",
                        hour: hour,
                        hours: hours.toFixed(1),
                      })}
                      role="gridcell"
                      aria-label={t("cellAria", {
                        day: DAYS[dayIndex] ?? "",
                        hour: hour,
                        hours: hours.toFixed(1),
                      })}
                    />
                  );
                })}
              </React.Fragment>
            ))}
          </div>
        </div>
        <figcaption className="sr-only">{t("figcaption")}</figcaption>
      </figure>
      <HeatmapHoursTable days={DAYS} hoursByCell={dataMap} />
    </>
  );
}
