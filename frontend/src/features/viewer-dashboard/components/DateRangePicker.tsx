"use client";

import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useId,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import dynamic from "next/dynamic";
import type { DateRange } from "react-day-picker";
import { useTranslations } from "next-intl";

import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { ChunkErrorCard } from "@/components/ChunkErrorCard";

// 日曆本體懶載入：觸發鈕/狀態/焦點邏輯留首載，打開彈出層才載
// DayPicker 與 date-fns locale。loading 固定尺寸避免彈出層跳動；
// chunk 失敗由局部 boundary 接住並顯示同尺寸錯誤卡（重新整理），
// 彈出層外殼與 Esc/焦點還原仍在，不可只留空白方塊。
// 寬度上限扣掉頁面左右留白與彈出層內距、邊框（共 50px），窄螢幕不超出。
const CALENDAR_BOX_CLASS = "h-[340px] w-[288px] max-w-[calc(100vw-50px)]";
const DateRangeCalendar = dynamic(
  () => import("./DateRangeCalendar").then((mod) => mod.DateRangeCalendar),
  {
    ssr: false,
    loading: () => <div role="status" aria-label="loading" className={CALENDAR_BOX_CLASS} />,
  }
);

// 首載不匯入 date-fns（format 會拖進預設語系）：以下日期運算
// 手寫且語意與 date-fns 同名函式一致——日曆天差用 UTC 日期分量
// 計算，跨 DST 不多算；startOfDay 取本地午夜。
function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function differenceInCalendarDays(later: Date, earlier: Date): number {
  const utc = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((utc(later) - utc(earlier)) / 86_400_000);
}

function formatMonthDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

// 自訂範圍上限（含頭尾天數），與後端 MAX_STATS_RANGE_DAYS 一致。
export const MAX_CUSTOM_RANGE_DAYS = 365;

/**
 * 自己算「點一個日期後的範圍」，不用 DayPicker v9 預設的 addToRange。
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
  const [from, to] = day.getTime() < prev.from.getTime() ? [day, prev.from] : [prev.from, day];
  if (differenceInCalendarDays(to, from) + 1 > MAX_CUSTOM_RANGE_DAYS) {
    return { from: day, to: undefined };
  }
  return { from, to };
}

// 彈出層開關＋焦點管理（主函式行數已近上限，抽 hook）。
// 開啟焦點移入彈出層容器本身（比照 DialogPanel 聚焦 panel；不聚焦特定
// 日期——defaultMonth 是 30 天前、今天不在畫面，且長按 Enter repeat
// 可能誤選起點）。關閉還原分兩類：Esc/選完自動關/清除/trigger 連點
// 記 pendingRestore，焦點掉 body 才還原 trigger；點外部/焦點移出
// （onBlur relatedTarget 在容器外）一律不還原——外部 mousedown 的
// setState 在瀏覽器移動焦點的預設動作前就 commit，只看 body 會搶
// 焦點害點擊落空。選完日期父層同 render 進 loading、trigger 變
// disabled，對 disabled 鈕 focus() 無效，故 pending 等 disabled
// 解除再還原；等待期間點外部或焦點已移別處（body 守衛）就放棄。
// 兩支 layout effect 不可合併：合併後彈出層開著時 disabled 變動
// 會把焦點搶回彈出層。Esc 組字中/repeat 不關（比照 DialogPanel）；
// 焦點在元件外時 Esc 不關（非 modal，不掛 document listener）。
function useDateRangePopup(disabled: boolean) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingRestoreRef = useRef(false);

  // 點擊外部關閉、不還原焦點；常駐 listener 兼取消待還原
  // （loading 等待期間使用者已點別處，解除後不可搶回）。
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        pendingRestoreRef.current = false;
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    pendingRestoreRef.current = false;
    dialogRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  useLayoutEffect(() => {
    if (isOpen || disabled || !pendingRestoreRef.current) return;
    pendingRestoreRef.current = false;
    if (document.activeElement === document.body) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, disabled]);

  const closeWithRestore = useCallback(() => {
    pendingRestoreRef.current = true;
    setIsOpen(false);
  }, []);

  const toggle = useCallback(() => {
    if (isOpen) closeWithRestore();
    else setIsOpen(true);
  }, [isOpen, closeWithRestore]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!isOpen || event.key !== "Escape") return;
      if (event.nativeEvent.isComposing || event.repeat) return;
      event.stopPropagation();
      event.preventDefault();
      closeWithRestore();
    },
    [isOpen, closeWithRestore]
  );

  // 焦點 Tab 移出容器就關閉、不還原（彈出層留著蓋內容且 Esc 失效）。
  // relatedTarget 為 null（視窗失焦、Safari 點按鈕不聚焦）不關。
  const handleBlur = useCallback(
    (event: FocusEvent) => {
      if (!isOpen) return;
      const next = event.relatedTarget as Node | null;
      if (next && containerRef.current && !containerRef.current.contains(next)) {
        pendingRestoreRef.current = false;
        setIsOpen(false);
      }
    },
    [isOpen]
  );

  return {
    isOpen,
    containerRef,
    dialogRef,
    triggerRef,
    toggle,
    closeWithRestore,
    handleKeyDown,
    handleBlur,
  };
}

interface DateRangePickerProps {
  onRangeSelect: (range: { startDate: Date; endDate: Date }) => void;
  disabled?: boolean;
  // 父層目前是否處於自訂範圍；切回預設時重設內部狀態。
  active?: boolean;
  // 載入失敗退回時父層遞增；清舊選取與去重（原 key 重掛的目的），
  // 但不重掛、不碰 pendingRestore，焦點還原得以存活。
  resetKey?: number;
  // 父層目前生效的自訂範圍（顯示專用）。失敗退回清內部選取後，
  // trigger 標籤顯示生效日期而非「自訂日期」；不灌回內部 range state，
  // 否則 emit effect 會觸發 onRangeSelect 清掉父層的失敗訊息。
  appliedRange?: { startDate: Date; endDate: Date } | null;
}

export function DateRangePicker({
  onRangeSelect,
  disabled = false,
  active = true,
  resetKey = 0,
  appliedRange = null,
}: DateRangePickerProps) {
  const t = useTranslations("datePicker");

  // trigger 宣告 aria-haspopup=dialog，彈出層須有對應 role 與 id 供
  // aria-controls 指向（useId 避免多實例撞 id）。非 modal（無 trap），
  // 不加 aria-modal。Esc/焦點移入與還原見 useDateRangePopup。
  const dialogId = useId();
  const [range, setRange] = useState<DateRange | undefined>(undefined);
  const {
    isOpen,
    containerRef,
    dialogRef,
    triggerRef,
    toggle,
    closeWithRestore,
    handleKeyDown,
    handleBlur,
  } = useDateRangePopup(disabled);

  // callback 用 ref 保存、同一範圍只觸發一次。舊寫法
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
      closeWithRestore();
    }
  }, [range, closeWithRestore]);

  // 父層切到預設範圍後，選擇器仍顯示舊範圍，且 lastEmittedRef
  // 去重會讓「再選回同一段」不觸發 callback。active 變 false 時清掉兩者。
  // 只依賴 active，不碰 callback，不影響上面的防迴圈。
  useEffect(() => {
    if (!active) {
      lastEmittedRef.current = null;
      setRange(undefined);
    }
  }, [active]);

  // 失敗退回重設（取代 key 重掛）。掛載時 range 本就 undefined、
  // 清除為 no-op，不需跳過初值；不碰 isOpen/pendingRestore。
  useEffect(() => {
    lastEmittedRef.current = null;
    setRange(undefined);
  }, [resetKey]);

  // trigger 顯示範圍——內部選取完整時優先（載入中的新目標）；半選
  // （只點起點後 Esc/點外部，range={from,to:undefined} 非 nullish）或已清
  // 時顯示仍生效的 appliedRange，active=false（預設範圍）不顯示。
  const shownRange =
    range?.from && range?.to
      ? range
      : active && appliedRange
        ? { from: appliedRange.startDate, to: appliedRange.endDate }
        : undefined;

  // 彈出層比 trigger 寬，640px 以上靠 trigger 右緣往左展開；手機沒有足夠
  // 左側空間，改以外層選擇器（TimeRangeSelector 的 relative）左緣定位，
  // 否則日曆左側會落在畫面外且捲不到。
  return (
    <div className="sm:relative" ref={containerRef} onKeyDown={handleKeyDown} onBlur={handleBlur}>
      <DateRangeTrigger
        range={shownRange}
        disabled={disabled}
        isOpen={isOpen}
        dialogId={dialogId}
        onToggle={toggle}
        buttonRef={triggerRef}
      />

      {isOpen && (
        <div
          ref={dialogRef}
          id={dialogId}
          role="dialog"
          aria-label={t("selectRange")}
          tabIndex={-1}
          className="absolute z-50 mt-2 left-0 sm:left-auto sm:right-0 bg-white dark:bg-[#1a1b26] border border-purple-200 dark:border-white/10 rounded-lg shadow-xl p-2 sm:p-4 w-max sm:min-w-[320px] outline-none"
        >
          <SectionErrorBoundary
            section="date-range-calendar"
            fallback={<ChunkErrorCard className={CALENDAR_BOX_CLASS} />}
          >
            <DateRangeCalendar
              range={range}
              maxRangeDays={MAX_CUSTOM_RANGE_DAYS}
              onSelectDate={(clicked) => setRange((prev) => nextRange(prev, clicked))}
            />
          </SectionErrorBoundary>
          <DateRangeFooter
            range={range}
            onClear={() => {
              setRange(undefined);
              closeWithRestore();
            }}
          />
        </div>
      )}
    </div>
  );
}

// footer 抽同檔子元件（resetKey effect 使主函式超 150 行上限；
// JSX 逐字搬移，hint/清除鈕 class 與文案不變）。
function DateRangeFooter({
  range,
  onClear,
}: {
  range: DateRange | undefined;
  onClear: () => void;
}) {
  const t = useTranslations("datePicker");
  return (
    <div className="mt-3 pt-3 border-t border-gray-700 flex justify-between items-center">
      {/* hint 深色 gray-500 疊 #1a1b26 僅約 3.5:1，補 dark:gray-400（約 6.6:1）比照清除鈕；淺色不變 */}
      <span className="text-xs text-gray-500 dark:text-gray-400">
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
        onClick={onClear}
        // 舊 hover:text-white 淺色白字疊白底消失；比照中性弱化鈕慣例
        // （videos/ThemeToggle/ChannelVideosSection）淺色 gray-500→hover
        // gray-700（靜態對比約 2.5:1→4.8:1，淺色靜態色一併修），深色不變。
        className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-white"
      >
        {t("clear")}
      </button>
    </div>
  );
}

interface DateRangeTriggerProps {
  range: DateRange | undefined;
  disabled: boolean;
  isOpen: boolean;
  dialogId: string;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}

// trigger 按鈕抽同檔子元件（主函式 complexity 26/182 行
// 超基準 20/150，只抽 trigger 即達標，DayPicker/style/footer 零 diff）。
// JSX 逐字搬移；className 模板字串內容不重新縮排，避免 class 屬性變樣。
function DateRangeTrigger({
  range,
  disabled,
  isOpen,
  dialogId,
  onToggle,
  buttonRef,
}: DateRangeTriggerProps) {
  const t = useTranslations("datePicker");

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      aria-controls={dialogId}
      aria-label={
        range?.from && range?.to
          ? t("selected", {
              start: formatMonthDay(range.from),
              end: formatMonthDay(range.to),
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
          {formatMonthDay(range.from)} - {formatMonthDay(range.to)}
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
