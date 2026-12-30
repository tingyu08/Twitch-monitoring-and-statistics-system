import React from "react";
import { useTranslations } from "next-intl";
import { DashboardCardWrapper } from "../DashboardCardWrapper";

interface Props {
  current: number;
  longest: number;
  className?: string;
  style?: React.CSSProperties;
}

export const StreakCard = React.forwardRef<
  HTMLDivElement,
  Props & React.HTMLAttributes<HTMLDivElement>
>(({ current, longest, ...props }, ref) => {
  const t = useTranslations("footprint");

  return (
    <DashboardCardWrapper ref={ref} title={t("streak")} {...props}>
      {/* 卡片預設高一列，超出的部分會被下一列不透明的卡片蓋住。最長
          天數須與標籤同一行、目前天數不留額外行高；標籤文案也須短，
          平板欄寬才放得進一行。手機不能調整大小，不能靠使用者拉高。 */}
      <div className="flex flex-col justify-start">
        <div className="text-xs text-slate-400">{t("currentStreak")}</div>
        <div className="text-2xl leading-none font-bold text-orange-400 flex items-center gap-2">
          {current} <span className="text-sm text-slate-400 font-normal">{t("daysUnit")}</span>
          {current > 0 && <span className="animate-pulse">🔥</span>}
        </div>
        <div className="flex flex-wrap gap-x-1 text-xs text-slate-400">
          <span>{t("longestStreak")}</span>
          <span className="font-semibold text-slate-300">{longest}</span>
          <span>{t("daysUnit")}</span>
        </div>
      </div>
    </DashboardCardWrapper>
  );
});
StreakCard.displayName = "StreakCard";
