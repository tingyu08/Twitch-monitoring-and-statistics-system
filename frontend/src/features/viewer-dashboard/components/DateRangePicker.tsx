"use client";

import { useState, useRef, useEffect, useId } from "react";
import { DayPicker, type DateRange } from "react-day-picker";
import { format, subDays, addDays, startOfDay, isBefore, differenceInCalendarDays } from "date-fns";
import { zhTW, enUS } from "date-fns/locale";
import { useTranslations, useLocale } from "next-intl";
import "react-day-picker/dist/style.css";

// 第 6 輪審查 CD：自訂範圍上限（含頭尾天數），與後端 MAX_STATS_RANGE_DAYS 一致。
export const MAX_CUSTOM_RANGE_DAYS = 365;

/**
 * 第 6 輪審查 CD：自己算「點一個日期後的範圍」，不用 DayPicker v9 預設的 addToRange。
 * - 預設（min=0）第一次點擊就回傳 { from: d, to: d }，單擊即送出單日並關閉。
 * - 若改傳 min={1}，同一天點第二下會被清空，無法選單日。
 * - 往回點（早於起點）不受 disabled.after 限制，可湊出超過 365 天的範圍。
 * 規則：沒有起點或範圍已完整 → 以該日為新起點；已有起點 → 組成範圍（同日 = 單日），
 * 超過上限則改以該日為新起點，不送出。
 */
export function nextRange(prev: DateRange | undefined, clicked: Date): DateRange {
  const day = startOfDay(clicked);
  if (!prev?.from || prev.to) {
    return { from: day, to: undefined };
  }
  const [from, to] = isBefore(day, prev.from) ? [day, prev.from] : [prev.from, day];
  if (differenceInCalendarDays(to, from) + 1 > MAX_CUSTOM_RANGE_DAYS) {
    return { from: day, to: undefined };
  }
  return { from, to };
}

interface DateRangePickerProps {
  onRangeSelect: (range: { startDate: Date; endDate: Date }) => void;
  disabled?: boolean;
  // 第 6 輪審查 BW：父層目前是否處於自訂範圍；切回預設時重設內部狀態。
  active?: boolean;
}

export function DateRangePicker({
  onRangeSelect,
  disabled = false,
  active = true,
}: DateRangePickerProps) {
  const t = useTranslations("datePicker");
  const localeStr = useLocale();
  const dateFnsLocale = localeStr === "zh-TW" ? zhTW : enUS;

  const [isOpen, setIsOpen] = useState(false);
  // ABP：trigger 宣告 aria-haspopup=dialog，彈出層須有對應 role 與 id 供
  // aria-controls 指向（useId 避免多實例撞 id）。非 modal（無 trap），
  // 不加 aria-modal；Esc/焦點還原列殘餘，本批不改開關/焦點行為。
  const dialogId = useId();
  const [range, setRange] = useState<DateRange | undefined>(undefined);
  const containerRef = useRef<HTMLDivElement>(null);

  // 點擊外部關閉
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  // 第 6 輪審查 BH：callback 用 ref 保存、同一範圍只觸發一次。舊寫法
  // deps 含 onRangeSelect，父層每次 render 都是新函式且 setCustomRange
  // 新物件，形成 effect→state→render→effect 無限循環卡死分頁。
  const onRangeSelectRef = useRef(onRangeSelect);
  useEffect(() => {
    onRangeSelectRef.current = onRangeSelect;
  }, [onRangeSelect]);
  const lastEmittedRef = useRef<string | null>(null);
  useEffect(() => {
    if (range?.from && range?.to) {
      const startDate = startOfDay(range.from);
      const endDate = startOfDay(range.to);
      const key = `${startDate.getTime()}:${endDate.getTime()}`;
      if (lastEmittedRef.current !== key) {
        lastEmittedRef.current = key;
        onRangeSelectRef.current({ startDate, endDate });
      }
      setIsOpen(false);
    }
  }, [range]);

  // 第 6 輪審查 BW：父層切到預設範圍後，選擇器仍顯示舊範圍，且 lastEmittedRef
  // 去重會讓「再選回同一段」不觸發 callback。active 變 false 時清掉兩者。
  // 只依賴 active，不碰 callback，不影響上面 BH 的防迴圈。
  useEffect(() => {
    if (!active) {
      lastEmittedRef.current = null;
      setRange(undefined);
    }
  }, [active]);

  const today = new Date();
  const defaultMonth = subDays(today, 30);

  return (
    <div className="relative" ref={containerRef}>
      <DateRangeTrigger
        range={range}
        disabled={disabled}
        isOpen={isOpen}
        dialogId={dialogId}
        onToggle={() => setIsOpen(!isOpen)}
      />

      {isOpen && (
        <div
          id={dialogId}
          role="dialog"
          aria-label={t("selectRange")}
          className="absolute z-50 mt-2 right-0 bg-white dark:bg-[#1a1b26] border border-purple-200 dark:border-white/10 rounded-lg shadow-xl p-4 min-w-[320px]"
        >
          {/* ABH：舊樣式用 v8 class 名（.rdp/.rdp-button 等）且 :global 寫在一般
              style 內，瀏覽器不認得整條丟棄，深色規則從未生效（僅 caption_label
              淺色規則活著，深色月份標題 #111827 疊深底幾乎看不見）。改 v9 class
              名＋.dark 後代選擇器，只修深色、淺色靜態外觀不變（淺色紫 accent/36px
              格子映射列殘餘待同意）。ABO：月份箭頭深淺色補 hover（只寫在 :hover
              規則內、靜態外觀零變化，不違反淺色不變）；v9 箭頭停用用
              aria-disabled 而非 disabled（Nav 原始碼核對），排除條件用前者；
              深色 hover 同時把 accent 調亮，否則紫箭頭疊 #374151 對比不足。 */}
          <style>
            {`
              .rdp-caption_label { color: #111827; font-weight: 600; }
              .rdp-button_previous:hover:not([aria-disabled="true"]),
              .rdp-button_next:hover:not([aria-disabled="true"]) {
                background-color: #f3f4f6;
                border-radius: 0.375rem;
              }

              /* 深色模式適配（.dark 在 html 上，後代選擇器有效） */
              .dark .rdp-root {
                --rdp-accent-color: #9333ea;
                --rdp-accent-background-color: rgba(168, 85, 247, 0.2);
                --rdp-today-color: #c084fc;
                color: #e5e7eb;
              }
              .dark .rdp-caption_label { color: #f3f4f6; }
              .dark .rdp-weekday { color: #9ca3af; opacity: 1; }
              .dark .rdp-day:not(.rdp-selected):not(.rdp-disabled) .rdp-day_button:hover {
                background-color: #374151;
              }
              .dark .rdp-button_previous:hover:not([aria-disabled="true"]),
              .dark .rdp-button_next:hover:not([aria-disabled="true"]) {
                background-color: #374151;
                --rdp-accent-color: #c084fc;
              }
              /* 只選起點時 v9 無 range_start（需 from+to），selected 只有外框，補紫底白字 */
              .dark .rdp-selected:not(.rdp-range_middle) .rdp-day_button {
                background-color: var(--rdp-accent-color);
                color: white;
              }
            `}
          </style>
          <DayPicker
            mode="range"
            defaultMonth={defaultMonth}
            selected={range}
            // 第 6 輪審查 CD：忽略 DayPicker 算好的範圍，只用點擊的日期自己組
            onSelect={(_next, clicked) => setRange((prev) => nextRange(prev, clicked))}
            locale={dateFnsLocale}
            // 第 6 輪審查 CD：選了起點後，前後都只開放上限內的日期
            disabled={
              range?.from && !range?.to
                ? [
                    {
                      after: new Date(
                        Math.min(
                          today.getTime(),
                          addDays(range.from, MAX_CUSTOM_RANGE_DAYS - 1).getTime()
                        )
                      ),
                    },
                    { before: subDays(range.from, MAX_CUSTOM_RANGE_DAYS - 1) },
                  ]
                : { after: today }
            }
            numberOfMonths={1}
            showOutsideDays
            fixedWeeks
          />
          <div className="mt-3 pt-3 border-t border-gray-700 flex justify-between items-center">
            <span className="text-xs text-gray-500">
              {range?.from
                ? range?.to
                  ? t("selectedDays", {
                      days: differenceInCalendarDays(range.to, range.from) + 1,
                    })
                  : t("selectEnd")
                : t("selectStart")}
            </span>
            <button
              type="button"
              onClick={() => {
                setRange(undefined);
                setIsOpen(false);
              }}
              // ABP：舊 hover:text-white 淺色白字疊白底消失；比照中性弱化鈕慣例
              // （videos/ThemeToggle/ChannelVideosSection）淺色 gray-500→hover
              // gray-700（靜態對比約 2.5:1→4.8:1，淺色靜態色一併修），深色不變。
              className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-white"
            >
              {t("clear")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface DateRangeTriggerProps {
  range: DateRange | undefined;
  disabled: boolean;
  isOpen: boolean;
  dialogId: string;
  onToggle: () => void;
}

// 第 6 輪審查 ABB：trigger 按鈕抽同檔子元件（主函式 complexity 26/182 行
// 超基準 20/150，只抽 trigger 即達標，DayPicker/style/footer 零 diff）。
// JSX 逐字搬移；className 模板字串內容不重新縮排，避免 class 屬性變樣。
function DateRangeTrigger({ range, disabled, isOpen, dialogId, onToggle }: DateRangeTriggerProps) {
  const t = useTranslations("datePicker");

  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      aria-controls={dialogId}
      aria-label={
        range?.from && range?.to
          ? t("selected", {
              start: format(range.from, "MM/dd"),
              end: format(range.to, "MM/dd"),
            })
          : t("selectRange")
      }
      className={`
          px-3 py-1.5 rounded-md text-sm font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-200
          border
          ${
            range?.from && range?.to
              ? "bg-purple-600 border-purple-600 text-white shadow-md"
              : "bg-white dark:bg-white/5 border-purple-200 dark:border-white/10 text-purple-700 dark:text-gray-400 hover:text-purple-900 dark:hover:text-white hover:bg-purple-50 dark:hover:bg-white/10"
          }
          ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}
        `}
    >
      {range?.from && range?.to ? (
        <>
          {format(range.from, "MM/dd")} - {format(range.to, "MM/dd")}
        </>
      ) : (
        <>
          <svg
            className="inline-block w-4 h-4 mr-1 -mt-0.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
            />
          </svg>
          {t("custom")}
        </>
      )}
    </button>
  );
}
