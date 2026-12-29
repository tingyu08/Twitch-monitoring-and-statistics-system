"use client";

import { useRef, type KeyboardEvent } from "react";

import { useTranslations } from "next-intl";
import { DateRangePicker } from "./DateRangePicker";

export type TimeRange = "7" | "30" | "90" | "all" | "custom";

export interface CustomDateRange {
  startDate: Date;
  endDate: Date;
}

export interface TimeRangeSelectorProps {
  currentRange: TimeRange;
  // 目前生效的自訂範圍，透傳 DateRangePicker appliedRange 顯示標籤
  // （失敗退回清內部選取後標籤仍顯示生效日期，非「自訂日期」）。
  customRange?: CustomDateRange | null;
  onRangeChange: (range: TimeRange) => void;
  onCustomRangeChange: (range: CustomDateRange) => void;
  disabled?: boolean;
  // 載入失敗退回時遞增，傳給 DateRangePicker 清舊選取（取代 key 重掛，
  // 重掛會遺失 pendingRestore 焦點還原）。
  resetKey?: number;
}

// Keep for compatibility if used elsewhere for logic
export const RANGE_OPTIONS = [
  { value: "7", label: "7 天", days: 7 },
  { value: "30", label: "30 天", days: 30 },
  { value: "90", label: "90 天", days: 90 },
  { value: "all", label: "全部", days: 365 },
] as const;

export function TimeRangeSelector({
  currentRange,
  customRange = null,
  onRangeChange,
  onCustomRangeChange,
  disabled = false,
  resetKey = 0,
}: TimeRangeSelectorProps) {
  const t = useTranslations("timeRange");
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Dynamic options with translations
  const displayOptions = [
    { value: "7", label: t("days7") },
    { value: "30", label: t("days30") },
    { value: "90", label: t("days90") },
    { value: "all", label: t("all") },
  ];

  // WAI-ARIA radio pattern——roving tabindex（已選顆為唯一 Tab 停點，
  // custom 無已選時第一顆）＋方向鍵移動並選取（selection follows focus）。
  // 起算點是有焦點那顆而非已選顆：失敗退回後焦點≠已選，從已選起算會卡死
  // 到不了更右的選項。修飾鍵不攔截（Alt+← 瀏覽器上一頁）；disabled 鎖定
  // 時先 preventDefault 防捲頁、但不移焦不選（焦點保留語意）。
  const checkedIndex = displayOptions.findIndex((option) => option.value === currentRange);
  const tabStopIndex = checkedIndex >= 0 ? checkedIndex : 0;
  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = displayOptions.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = index === last ? 0 : index + 1;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = index === 0 ? last : index - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    if (disabled) return;
    radioRefs.current[next]?.focus();
    const nextOption = displayOptions[next];
    if (nextOption) onRangeChange(nextOption.value as TimeRange);
  };

  return (
    // relative 是手機上日曆彈出層的定位基準（見 DateRangePicker）
    <div
      className="relative flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3"
      role="group"
      aria-label={t("label")}
    >
      <span id="time-range-label" className="text-sm theme-text-secondary whitespace-nowrap">
        {t("label")}
      </span>

      <div className="flex flex-wrap items-center gap-2">
        <div
          className="flex bg-white dark:bg-[#1a1b26] rounded-lg p-0.5 sm:p-1 border border-purple-200 dark:border-white/5"
          role="radiogroup"
          aria-labelledby="time-range-label"
        >
          {displayOptions.map((option, index) => (
            <button
              key={option.value}
              ref={(el) => {
                radioRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={currentRange === option.value}
              tabIndex={index === tabStopIndex ? 0 : -1}
              onKeyDown={(event) => handleRadioKeyDown(event, index)}
              // loading 用 aria-disabled 而非原生 disabled——被聚焦的鈕
              // 變原生 disabled 會掉焦點到 body 且無還原；aria-disabled 保留
              // 焦點與 tab 位置，onClick guard 擋觸發（鍵盤 Enter/Space 同走 click）。
              aria-disabled={disabled || undefined}
              onClick={() => {
                if (!disabled) onRangeChange(option.value as TimeRange);
              }}
              className={`
                px-2 sm:px-3 py-1 sm:py-1.5 rounded-md text-xs sm:text-sm font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-200
                ${
                  currentRange === option.value
                    ? "bg-purple-600 text-white shadow-sm shadow-purple-900/20"
                    : "text-purple-700 dark:text-gray-400 hover:text-purple-900 dark:hover:text-white hover:bg-purple-50 dark:hover:bg-white/5"
                }
                ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}
              `}
            >
              {option.label}
            </button>
          ))}
        </div>

        <div className="flex items-center">
          {/* 切回預設範圍時讓選擇器重設 */}
          <DateRangePicker
            onRangeSelect={onCustomRangeChange}
            disabled={disabled}
            active={currentRange === "custom"}
            resetKey={resetKey}
            appliedRange={customRange}
          />
        </div>
      </div>

      {currentRange === "custom" && (
        <span className="text-xs text-purple-600 dark:text-purple-300 animate-in fade-in">
          {t("custom")}
        </span>
      )}
    </div>
  );
}

export function getRangeDays(range: TimeRange): number {
  const option = RANGE_OPTIONS.find((opt) => opt.value === range);
  return option?.days || 30;
}

export function getCustomRangeDays(range: CustomDateRange): number {
  // 日曆天數，跨 DST 不多算（UTC 日期分量相減，不匯入 date-fns 進首載）
  const utc = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.abs(Math.round((utc(range.endDate) - utc(range.startDate)) / 86_400_000)) + 1;
}
