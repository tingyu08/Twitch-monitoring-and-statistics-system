import React from "react";
import { useTranslations } from "next-intl";
import { DashboardCardWrapper } from "../DashboardCardWrapper";

interface Props {
  minutes: number;
  className?: string;
  style?: React.CSSProperties;
}

export const TotalWatchTimeCard = React.forwardRef<
  HTMLDivElement,
  Props & React.HTMLAttributes<HTMLDivElement>
>(({ minutes, ...props }, ref) => {
  const t = useTranslations("footprint");

  return (
    <DashboardCardWrapper ref={ref} title={t("totalWatchHours")} {...props}>
      {/* 卡片預設高一列（100px），超出的部分會被下一列不透明的卡片
          蓋住，標題以下只放得下一行時數加兩行小字；手機不能調整大小，
          不能靠使用者拉高。窄卡片的推估說明會折成兩行，此時須收起
          分鐘數（與時數是同一個值），否則說明第二行被蓋住。 */}
      <div className="@container flex flex-col justify-start">
        <div className="flex items-baseline gap-1">
          <span className="text-2xl leading-none font-bold text-blue-400 tracking-tight">
            {(minutes / 60).toFixed(1)}
          </span>
          <span className="text-sm leading-none text-slate-400">{t("hours")}</span>
        </div>
        <div className="hidden @[12rem]:block text-xs text-slate-500">
          {t("accumulatedMinutes", { minutes: minutes.toLocaleString() })}
        </div>
        <div className="text-xs text-slate-500">{t("watchTimeEstimateNote")}</div>
      </div>
    </DashboardCardWrapper>
  );
});
TotalWatchTimeCard.displayName = "TotalWatchTimeCard";
