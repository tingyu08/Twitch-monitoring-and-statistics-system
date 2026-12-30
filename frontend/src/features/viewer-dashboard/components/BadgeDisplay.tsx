import { useEffect, useRef, useState } from "react";
import type { FocusEvent } from "react";
import { useTranslations } from "next-intl";
import { BADGE_CONFIG } from "../config/badges.config";
import { Badge } from "@/lib/api/lifetime-stats";
import { cn } from "@/lib/utils/cn";

interface BadgeDisplayProps {
  badge: Badge;
  size?: "sm" | "md" | "lg";
  showName?: boolean;
}

// tooltip 開關狀態：hover 與鍵盤 focus 各自獨立，任一成立就顯示，
// mouseLeave／blur 只清自己那份，兩者同時成立時離開一方不會誤關。
// Esc 與外部 pointerdown 直接兩份都清（觸控點開後點空白處也要關得掉），
// 之後重新 hover 仍會再開，不留 dismissed 狀態卡住。
function useBadgeTooltip() {
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [tooltipPosition, setTooltipPosition] = useState<"top" | "bottom">("top");
  const badgeRef = useRef<HTMLDivElement>(null);
  const isOpen = isHovered || isFocused;

  // Determine tooltip position based on available space
  const updatePosition = () => {
    if (badgeRef.current) {
      const rect = badgeRef.current.getBoundingClientRect();
      const spaceAbove = rect.top;
      const tooltipHeight = 120; // Approximate tooltip height

      // If not enough space above, show below
      setTooltipPosition(spaceAbove < tooltipHeight ? "bottom" : "top");
    }
  };

  const handleMouseEnter = () => {
    updatePosition();
    setIsHovered(true);
  };

  const handleMouseLeave = () => {
    setIsHovered(false);
  };

  const handleFocus = (event: FocusEvent<HTMLButtonElement>) => {
    // 滑鼠點擊也會讓按鈕取得焦點，若照樣開啟，移開後 tooltip 會殘留，
    // 再 hover 別枚就同時出現兩個；只有鍵盤 focus（focus-visible）才開啟。
    let focusVisible = true;
    try {
      focusVisible = event.currentTarget.matches(":focus-visible");
    } catch {
      // 不支援 :focus-visible 的環境退回一律開啟，寧可多顯示也不要鍵盤看不到
      focusVisible = true;
    }
    if (focusVisible) {
      updatePosition();
      setIsFocused(true);
    }
  };

  const handleBlur = () => {
    setIsFocused(false);
  };

  useEffect(() => {
    if (!isOpen) return;
    const close = () => {
      setIsHovered(false);
      setIsFocused(false);
    };
    // 只有 hover 時焦點不在徽章上，元素收不到 keydown，Esc 必須掛 document；
    // 只在開啟期間掛，且不 preventDefault／stopPropagation，不干擾其他 Esc 處理。
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (badgeRef.current && !badgeRef.current.contains(event.target as Node)) close();
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isOpen]);

  return {
    badgeRef,
    isOpen,
    tooltipPosition,
    handleMouseEnter,
    handleMouseLeave,
    handleFocus,
    handleBlur,
  };
}

export const BadgeDisplay = ({ badge, size = "md", showName = true }: BadgeDisplayProps) => {
  const t = useTranslations("footprint");
  const config = BADGE_CONFIG[badge.id];
  const {
    badgeRef,
    isOpen,
    tooltipPosition,
    handleMouseEnter,
    handleMouseLeave,
    handleFocus,
    handleBlur,
  } = useBadgeTooltip();

  if (!config) return null;

  const isLocked = !badge.unlockedAt || badge.progress < 100;

  // Use translations for name and description
  const badgeName = t(`badgeItems.${badge.id}.name`);
  const badgeDesc = t(`badgeItems.${badge.id}.desc`);
  const statusText = t(isLocked ? "badgeStatus.locked" : "badgeStatus.unlocked");
  // 完整資訊（名稱／狀態／條件／進度）全放進按鈕的 aria-label 一次播報，
  // tooltip 只負責視覺並 aria-hidden，否則名稱與狀態會被重複播報。
  const summary = t("badgeStatus.summary", {
    name: badgeName,
    status: statusText,
    desc: badgeDesc,
    progress: Math.floor(badge.progress),
  });

  return (
    <div
      ref={badgeRef}
      className={cn(
        "flex flex-col items-center relative cursor-help transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-200",
        isOpen && "z-[100]" // Elevate z-index when tooltip is open
      )}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <button
        type="button"
        aria-label={summary}
        onFocus={handleFocus}
        onBlur={handleBlur}
        className="flex flex-col items-center rounded-xl cursor-help focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
      >
        <span className="relative">
          <span
            aria-hidden="true"
            className={cn(
              "rounded-full flex items-center justify-center bg-slate-800 border transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-300",
              isLocked
                ? "border-slate-700 text-slate-500 opacity-50 grayscale"
                : `${config.color} border-current/30`,
              size === "sm" && "w-8 h-8 text-sm",
              size === "md" && "w-10 h-10 lg:w-11 lg:h-11 text-xl lg:text-2xl",
              size === "lg" && "w-16 h-16 text-3xl",
              !isLocked && isOpen && "scale-105 shadow-[0_0_15px_rgba(255,255,255,0.1)]"
            )}
          >
            {config.icon}
          </span>
          {/* 狀態文字標籤疊在圖示角落（不佔版面高度）：鎖定與否不能只靠
              透明度／灰階區分；放在灰階層外面，否則會一起變淡看不清。 */}
          <span
            className={cn(
              "absolute -top-1 -right-2 whitespace-nowrap rounded-full border px-1 py-0.5 text-[9px] leading-none",
              isLocked
                ? "bg-slate-800 border-slate-500 text-slate-200"
                : "bg-emerald-950 border-emerald-700 text-emerald-300"
            )}
          >
            {statusText}
          </span>
        </span>

        {showName && (
          <span
            className={cn(
              "text-[10px] text-slate-400 mt-1 max-w-[60px] text-center truncate transition-colors",
              // 鎖定名稱不加 opacity：slate-400 再半透明對比不足 AA
              isOpen && "text-white"
            )}
          >
            {badgeName}
          </span>
        )}
      </button>

      {/* Tooltip：純視覺，資訊已在按鈕 aria-label，整塊對報讀隱藏避免重複 */}
      {isOpen && (
        <BadgeTooltip
          badge={badge}
          badgeName={badgeName}
          badgeDesc={badgeDesc}
          isLocked={isLocked}
          tooltipPosition={tooltipPosition}
        />
      )}
    </div>
  );
};

interface BadgeTooltipProps {
  badge: Badge;
  badgeName: string;
  badgeDesc: string;
  isLocked: boolean;
  tooltipPosition: "top" | "bottom";
}

// tooltip 抽同檔子元件（complexity 21 超基準 20），
// JSX 逐字搬移；badgeName/badgeDesc 仍由主元件算，t() 呼叫時機不變。
function BadgeTooltip({
  badge,
  badgeName,
  badgeDesc,
  isLocked,
  tooltipPosition,
}: BadgeTooltipProps) {
  const t = useTranslations("footprint");

  return (
    <div
      aria-hidden="true"
      className={cn(
        "absolute left-1/2 transform -translate-x-1/2 w-48 p-3 bg-slate-950/95 backdrop-blur-md border border-slate-700/50 rounded-xl shadow-2xl text-xs",
        // before 偽元素補滿與徽章間的 8px 間隙，滑鼠移進 tooltip 不會先斷 hover
        tooltipPosition === "top"
          ? "bottom-full mb-2 before:absolute before:inset-x-0 before:top-full before:h-2 before:content-['']"
          : "top-full mt-2 before:absolute before:inset-x-0 before:bottom-full before:h-2 before:content-['']"
      )}
      style={{ zIndex: 9999 }}
    >
      <div className="font-bold text-white mb-1.5 flex items-center justify-between gap-2">
        <span className="truncate">{badgeName}</span>
        {isLocked ? (
          <span className="text-[10px] bg-slate-800 px-1.5 py-0.5 rounded text-slate-400 whitespace-nowrap border border-slate-700">
            {t("badgeStatus.locked")}
          </span>
        ) : (
          <span className="text-[10px] bg-emerald-950/50 px-1.5 py-0.5 rounded text-emerald-400 whitespace-nowrap border border-emerald-900/50">
            {t("badgeStatus.unlocked")}
          </span>
        )}
      </div>
      <div className="text-slate-300 mb-3 leading-relaxed border-b border-slate-800 pb-2">
        {badgeDesc}
      </div>

      <div className="space-y-1.5">
        <div className="flex justify-between text-[10px]">
          <span className="text-slate-400">{t("badgeStatus.progress")}</span>
          <span className={cn("font-medium", isLocked ? "text-blue-400" : "text-emerald-400")}>
            {Math.floor(badge.progress)}%
          </span>
        </div>
        <div className="w-full bg-slate-800 h-1.5 rounded-full overflow-hidden">
          <div
            className={cn(
              "h-full transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-500",
              !isLocked ? "bg-emerald-500" : "bg-blue-500"
            )}
            style={{ width: `${Math.min(100, badge.progress)}%` }}
          />
        </div>
      </div>

      {/* Arrow */}
      <div
        className={cn(
          "absolute left-1/2 -translate-x-1/2 w-0 h-0 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent",
          tooltipPosition === "top"
            ? "top-full border-t-[6px] border-t-slate-700/50"
            : "bottom-full border-b-[6px] border-b-slate-700/50"
        )}
      />
    </div>
  );
}
