import React from "react";
import { useLocale, useTranslations } from "next-intl";
import { DashboardCardWrapper } from "../DashboardCardWrapper";

interface Props {
  days: number;
  startDate: string | null;
  className?: string;
  style?: React.CSSProperties;
}

export const TrackingDaysCard = React.forwardRef<
  HTMLDivElement,
  Props & React.HTMLAttributes<HTMLDivElement>
>(({ days, startDate, ...props }, ref) => {
  const t = useTranslations("footprint");
  const locale = useLocale();

  let startedText = "-";
  if (startDate) {
    try {
      // 第 3 輪審查 L1：startDate 是每日統計的 UTC 午夜（firstWatchedAt 來自
      // dailyStatsAgg._min.date）；不指定時區時 UTC 以西的使用者會早一天。
      startedText = new Date(startDate).toLocaleDateString(locale, {
        timeZone: "UTC",
      });
    } catch (e) {}
  }

  return (
    <DashboardCardWrapper ref={ref} title={t("trackingDays")} {...props}>
      <div className="flex flex-col justify-start">
        <div className="flex items-baseline gap-1">
          <span className="text-3xl lg:text-4xl font-bold text-indigo-400 tracking-tight">
            {days}
          </span>
          <span className="text-sm text-slate-400">{t("days")}</span>
        </div>
        <div className="text-xs text-slate-500 mt-1">
          {t("since", { date: startedText })}
        </div>
      </div>
    </DashboardCardWrapper>
  );
});
TrackingDaysCard.displayName = "TrackingDaysCard";
