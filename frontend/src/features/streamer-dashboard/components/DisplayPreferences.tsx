/**
 * Display Preferences Component
 *
 * 顯示設定面板，讓用戶控制儀表板各區塊的顯示/隱藏
 * Story 1.5: 實況主儀表板 UX 偏好設定
 */

"use client";

import {
  useState,
  useRef,
  useEffect,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useTranslations } from "next-intl";
import { PREFERENCE_ITEMS, type UiPreferences } from "../hooks/useUiPreferences";

// ADF：唯一正式呼叫端（streamer/page）固定傳 preferences+onToggle 的
// compact 版面；非 compact 版面、compact prop、內部 useUiPreferences
// fallback 與 default export 皆零正式消費者，已刪除（對比不過 AA 的
// 死碼修了也沒人用）。props 改 required。
interface DisplayPreferencesProps {
  /** 偏好設定（受控） */
  preferences: UiPreferences;
  /** 切換偏好的回調 */
  onToggle: (key: keyof UiPreferences) => void;
}

// AAU：原 keyMap 在 map 內每項重建且型別 Record<string, string>，
// PREFERENCE_ITEMS 新增 key 漏填翻譯時 t(undefined) 靜默壞掉；提成模組
// 常數並以 keyof UiPreferences 限定，漏填直接編譯失敗。須放本檔：
// 多支測試整支 mock useUiPreferences 模組，放那邊常數會是 undefined。
const PREFERENCE_TRANSLATION_KEYS: Record<keyof UiPreferences, string> = {
  showSummaryCards: "summaryCards",
  showTimeSeriesChart: "timeSeries",
  showHeatmapChart: "heatmap",
  showSubscriptionChart: "subs",
};

/**
 * Toggle 開關組件
 */
function Toggle({
  checked,
  onChange,
  label,
  description,
  icon,
  id,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  description: string;
  icon: string;
  id: string;
}) {
  // ADL：aria-describedby 指可見說明（比照 PrivacyToggleRow ADB）；
  // 原 sr-only「Enabled/Disabled {label}」硬編碼英文且與 checkbox
  // 原生 checked 播報重複，刪除而非翻譯，說明改由 describedby 播報。
  return (
    <label
      htmlFor={id}
      className="flex items-center justify-between p-3 rounded-lg bg-gray-800/50 hover:bg-gray-700/50 cursor-pointer transition-colors group"
    >
      <div className="flex items-center gap-3">
        <span className="text-xl" role="img" aria-hidden="true">
          {icon}
        </span>
        <div>
          <div className="text-sm font-medium text-white group-hover:text-purple-300 transition-colors">
            {label}
          </div>
          <div id={`${id}-desc`} className="text-xs text-gray-400">
            {description}
          </div>
        </div>
      </div>

      {/* Toggle Switch */}
      <div className="relative">
        <input
          type="checkbox"
          id={id}
          aria-label={label}
          checked={checked}
          onChange={onChange}
          className="sr-only peer"
          aria-describedby={`${id}-desc`}
        />
        <div
          className={`
            w-11 h-6 rounded-full transition-colors
            ${checked ? "bg-purple-600" : "bg-gray-600"}
            peer-focus:ring-2 peer-focus:ring-purple-500 peer-focus:ring-offset-2 peer-focus:ring-offset-gray-900
          `}
        />
        <div
          className={`
            absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow-md transition-transform
            ${checked ? "translate-x-5" : "translate-x-0"}
          `}
        />
      </div>
    </label>
  );
}

/**
 * 顯示設定面板
 */
export function DisplayPreferences({ preferences, onToggle }: DisplayPreferencesProps) {
  const t = useTranslations("streamer.layout");
  const [isExpanded, setIsExpanded] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Map preference items to translations
  const translatedItems = PREFERENCE_ITEMS.map((item) => {
    const tKey = PREFERENCE_TRANSLATION_KEYS[item.key];
    return {
      ...item,
      label: t(tKey),
      description: t(`${tKey}Desc`),
    };
  });

  // 點擊外部關閉下拉面板
  useEffect(() => {
    if (!isExpanded) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsExpanded(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isExpanded]);

  // ADL：Esc 關閉並還原焦點至 trigger（比照 DateRangePicker/DialogPanel：
  // 組字中/repeat 不關；非 modal 不掛 document listener，焦點在容器外
  // 時 Esc 不關）。容器 tabIndex=-1 讓點面板留白/Safari 點 trigger
  // 未聚焦時焦點落容器，Esc 才收得到。
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isExpanded || event.key !== "Escape") return;
    if (event.nativeEvent.isComposing || event.repeat) return;
    event.stopPropagation();
    event.preventDefault();
    setIsExpanded(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  // ADL：焦點 Tab 移出容器就關閉、不還原（比照 DateRangePicker）；
  // relatedTarget 為 null（視窗失焦、點 label/留白）不關。
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!isExpanded) return;
    const next = event.relatedTarget as Node | null;
    if (next && dropdownRef.current && !dropdownRef.current.contains(next)) {
      setIsExpanded(false);
    }
  };

  // ADL：計數由 PREFERENCE_ITEMS 衍生（原 Object.values 會把
  // localStorage 合併進來的未知舊 key 多算、總數寫死 4 會漂移）。
  const visibleCount = PREFERENCE_ITEMS.filter((item) => preferences[item.key]).length;
  const totalCount = PREFERENCE_ITEMS.length;

  // AAU：版面抽成同檔子元件（行數上限）；ADF 刪非 compact 後僅剩此版面。
  return (
    <DisplayPreferencesPanel
      translatedItems={translatedItems}
      preferences={preferences}
      togglePreference={onToggle}
      visibleCount={visibleCount}
      totalCount={totalCount}
      isExpanded={isExpanded}
      onToggleExpanded={() => setIsExpanded(!isExpanded)}
      dropdownRef={dropdownRef}
      triggerRef={triggerRef}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    />
  );
}

interface DisplayPreferencesPanelProps {
  translatedItems: typeof PREFERENCE_ITEMS;
  preferences: UiPreferences;
  togglePreference: (key: keyof UiPreferences) => void;
  visibleCount: number;
  totalCount: number;
  isExpanded: boolean;
  onToggleExpanded: () => void;
  dropdownRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onBlur: (event: FocusEvent<HTMLDivElement>) => void;
}

// AAU：自 DisplayPreferences 抽出（行數上限），JSX 逐字搬移；
// t 在子元件各自取，不經 props 傳遞。ADF：原 Compact 版面，
// 非 compact 刪除後改名 Panel。
function DisplayPreferencesPanel({
  translatedItems,
  preferences,
  togglePreference,
  visibleCount,
  totalCount,
  isExpanded,
  onToggleExpanded,
  dropdownRef,
  triggerRef,
  onKeyDown,
  onBlur,
}: DisplayPreferencesPanelProps) {
  const t = useTranslations("streamer.layout");
  // 按鈕 + 下拉面板
  return (
    <div
      className="relative outline-none"
      ref={dropdownRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      <button
        ref={triggerRef}
        onClick={onToggleExpanded}
        className="flex items-center gap-2 px-3 py-1.5 text-sm text-gray-300 hover:text-white bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors"
        aria-expanded={isExpanded}
        aria-controls="display-preferences-panel"
        data-testid="display-preferences-button"
      >
        <svg
          className="w-4 h-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
          />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
          />
        </svg>
        <span>{t("displaySettings")}</span>
        <span className="text-xs text-gray-300">
          ({visibleCount}/{totalCount})
        </span>
        <svg
          className={`w-4 h-4 transition-transform ${isExpanded ? "rotate-180" : ""}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* 下拉面板 */}
      {isExpanded && (
        <div
          id="display-preferences-panel"
          className="absolute right-0 top-full mt-2 w-80 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50"
          data-testid="display-preferences-panel"
        >
          <div className="p-4 space-y-2">
            <div className="text-sm font-medium text-gray-300 mb-3">{t("showHide")}</div>
            {translatedItems.map((item) => (
              <Toggle
                key={item.key}
                id={`pref-${item.key}`}
                checked={preferences[item.key]}
                onChange={() => togglePreference(item.key)}
                label={item.label}
                description={item.description}
                icon={item.icon}
              />
            ))}

            {/* Quick Actions */}
            <div className="flex gap-2 pt-3 border-t border-gray-700/50 mt-3">
              <button
                onClick={() => {
                  PREFERENCE_ITEMS.forEach((item) => {
                    if (!preferences[item.key]) {
                      togglePreference(item.key);
                    }
                  });
                }}
                className="flex-1 px-3 py-1.5 text-xs text-gray-300 hover:text-white bg-gray-700/50 hover:bg-gray-600/50 rounded transition-colors"
                data-testid="show-all-button"
              >
                {t("showAll")}
              </button>
              <button
                onClick={() => {
                  PREFERENCE_ITEMS.forEach((item) => {
                    if (preferences[item.key]) {
                      togglePreference(item.key);
                    }
                  });
                }}
                className="flex-1 px-3 py-1.5 text-xs text-gray-300 hover:text-white bg-gray-700/50 hover:bg-gray-600/50 rounded transition-colors"
                data-testid="hide-all-button"
              >
                {t("hideAll")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
