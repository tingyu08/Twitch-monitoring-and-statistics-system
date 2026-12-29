"use client";

// 日曆本體（DayPicker + date-fns locale + 樣式）獨立成懶載入 chunk：
// 觸發鈕常駐首載、彈出層打開才需要日曆，靜態匯入會把整包
// react-day-picker/date-fns 拖進路由 first-load。由 DateRangePicker
// 以 next/dynamic 載入，勿在其他地方靜態匯入本檔。
import { DayPicker, type DateRange } from "react-day-picker";
import { addDays, subDays } from "date-fns";
import { zhTW, enUS } from "date-fns/locale";
import { useLocale } from "next-intl";
import "react-day-picker/dist/style.css";

export function DateRangeCalendar({
  range,
  maxRangeDays,
  onSelectDate,
}: {
  range: DateRange | undefined;
  maxRangeDays: number;
  onSelectDate: (clicked: Date) => void;
}) {
  const localeStr = useLocale();
  const dateFnsLocale = localeStr === "zh-TW" ? zhTW : enUS;
  const today = new Date();
  const defaultMonth = subDays(today, 30);

  return (
    <>
      {/* 舊樣式用 v8 class 名（.rdp/.rdp-button 等）且 :global 寫在一般
          style 內，瀏覽器不認得整條丟棄，深色規則從未生效（僅 caption_label
          淺色規則活著，深色月份標題 #111827 疊深底幾乎看不見）。改 v9 class
          名＋.dark 後代選擇器，只修深色、淺色靜態外觀不變（淺色紫 accent/36px
          格子映射列殘餘待同意）。月份箭頭深淺色補 hover（只寫在 :hover
          規則內、靜態外觀零變化，不違反淺色不變）；v9 箭頭停用用
          aria-disabled 而非 disabled（Nav 原始碼核對），排除條件用前者；
          深色 hover 同時把 accent 調亮，否則紫箭頭疊 #374151 對比不足。
          日期格預設 44px，七欄共 308px；358px 以下的螢幕按寬度縮小，
          50px 是頁面左右留白 32px 加彈出層內距與邊框 18px。 */}
      <style>
        {`
              .rdp-root {
                --rdp-day-width: min(44px, calc((100vw - 50px) / 7));
                --rdp-day_button-width: min(42px, calc((100vw - 64px) / 7));
                --rdp-day_button-height: var(--rdp-day_button-width);
              }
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
        // 忽略 DayPicker 算好的範圍，只用點擊的日期自己組
        onSelect={(_next, clicked) => onSelectDate(clicked)}
        locale={dateFnsLocale}
        // 選了起點後，前後都只開放上限內的日期
        disabled={
          range?.from && !range?.to
            ? [
                {
                  after: new Date(
                    Math.min(today.getTime(), addDays(range.from, maxRangeDays - 1).getTime())
                  ),
                },
                { before: subDays(range.from, maxRangeDays - 1) },
              ]
            : { after: today }
        }
        numberOfMonths={1}
        showOutsideDays
        fixedWeeks
      />
    </>
  );
}
