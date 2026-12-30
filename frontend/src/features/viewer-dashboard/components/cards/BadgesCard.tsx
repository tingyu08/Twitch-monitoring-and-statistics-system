import React from "react";
import { useTranslations } from "next-intl";
import { DashboardCardWrapper } from "../DashboardCardWrapper";
import { Badge } from "@/lib/api/lifetime-stats";
import { BadgeDisplay } from "../BadgeDisplay";

interface Props {
  badges: Badge[];
  className?: string;
  style?: React.CSSProperties;
}

export const BadgesCard = React.forwardRef<
  HTMLDivElement,
  Props & React.HTMLAttributes<HTMLDivElement>
>(({ badges, ...props }, ref) => {
  const t = useTranslations("footprint");

  return (
    <DashboardCardWrapper ref={ref} title={t("badges")} className="overflow-visible" {...props}>
      {/* 全部徽章共四排，卡片預設高三列。桌機只加寬欄距：列距或圖示
          （尺寸見 BadgeDisplay 的 md）會乘上四排，放大前須核對最後一排
          名稱仍在卡片內。 */}
      <div className="grid grid-cols-4 gap-2 lg:gap-x-3 p-1 content-start overflow-visible">
        {badges.map((badge) => (
          <BadgeDisplay key={badge.id} badge={badge} size="md" />
        ))}
      </div>
    </DashboardCardWrapper>
  );
});
BadgesCard.displayName = "BadgesCard";
