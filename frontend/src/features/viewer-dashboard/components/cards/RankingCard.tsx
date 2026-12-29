import React from "react";
import { useTranslations } from "next-intl";
import { DashboardCardWrapper } from "../DashboardCardWrapper";

interface Props {
  watchPercentile: number;
  msgPercentile: number;
  className?: string;
  style?: React.CSSProperties;
}

// 顯示到小數一位，更前面的名次一律寫成這個下限
const MIN_TOP_PERCENT = 0.1;

export const RankingCard = React.forwardRef<
  HTMLDivElement,
  Props & React.HTMLAttributes<HTMLDivElement>
>(({ watchPercentile, msgPercentile, ...props }, ref) => {
  const t = useTranslations("footprint");

  // 百分位是贏過其他人的比例，100 只會出現在唯一的第一名（同分者
  // 都低於 100），直接相減會變成「前 0.0%」。人數多的頻道第二名起
  // 相減後也可能四捨五入成 0.0，須套下限。
  const rankText = (percentile: number): string =>
    percentile >= 100
      ? t("topRank")
      : t("topPercent", { percent: Math.max(100 - percentile, MIN_TOP_PERCENT).toFixed(1) });

  return (
    <DashboardCardWrapper ref={ref} title={t("engagementRanking")} {...props}>
      <div className="flex flex-col gap-2 justify-start">
        <div>
          <div className="flex justify-between text-xs text-slate-400 mb-1">
            <span>{t("watchRank")}</span>
            <span className="text-white">{rankText(watchPercentile)}</span>
          </div>
          <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-blue-500 rounded-full"
              style={{ width: `${watchPercentile}%` }}
            />
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs text-slate-400 mb-1">
            <span>{t("interactionRank")}</span>
            <span className="text-white">{rankText(msgPercentile)}</span>
          </div>
          <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full"
              style={{ width: `${msgPercentile}%` }}
            />
          </div>
        </div>
      </div>
    </DashboardCardWrapper>
  );
});
RankingCard.displayName = "RankingCard";
