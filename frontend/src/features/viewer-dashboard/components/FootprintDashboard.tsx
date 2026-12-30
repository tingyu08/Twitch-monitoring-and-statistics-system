"use client";

import { omitUndefined } from "@/lib/omit-undefined";
import React, { useState, useEffect, useMemo, useCallback } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
// v2 預設匯出不認 v1 props，legacy 才相容 isDraggable 等
import GridLayout from "react-grid-layout/legacy";
import debounce from "lodash.debounce";
import { LifetimeStatsResponse } from "@/lib/api/lifetime-stats";
import {
  DashboardLayout,
  DashboardLayoutItem,
  saveDashboardLayout,
  resetDashboardLayout,
} from "@/lib/api/dashboard-layout";

import { CardGridFrame, GRID_COLS } from "./CardGridFrame";
import { TotalWatchTimeCard } from "./cards/TotalWatchTimeCard";
import { TotalMessagesCard } from "./cards/TotalMessagesCard";
import { TrackingDaysCard } from "./cards/TrackingDaysCard";
import { StreakCard } from "./cards/StreakCard";
import { RadarChartCard } from "./cards/RadarChartCard";
import { BadgesCard } from "./cards/BadgesCard";
import { MostActiveMonthCard } from "./cards/MostActiveMonthCard";
import { RankingCard } from "./cards/RankingCard";
import { AvgSessionCard } from "./cards/AvgSessionCard";

import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";

// 與後端存/讀的九欄佈局同形，直接別名 openapi 產生型別。
// RGL per-item 的 static/isDraggable/isResizable 從未寫入（normalize
// 剝除、後端存讀剝除），拖曳/縮放由 grid-level props 控制，不再宣告。
type DashboardGridItem = DashboardLayoutItem;

const DEFAULT_LAYOUT: DashboardGridItem[] = [
  { i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "total-messages", x: 3, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "tracking-days", x: 6, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "streak", x: 9, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "radar-chart", x: 0, y: 1, w: 6, h: 3, minW: 4, minH: 2 },
  { i: "badges", x: 6, y: 1, w: 6, h: 3, minW: 4, minH: 2 },
  { i: "most-active-month", x: 0, y: 4, w: 4, h: 1, minW: 2, minH: 1 },
  { i: "ranking", x: 4, y: 4, w: 4, h: 1, minW: 3, minH: 1 },
  { i: "avg-session", x: 8, y: 4, w: 4, h: 1, minW: 2, minH: 1 },
];

// 一列高的卡片須放得下最滿的內容，否則最後一行會掉出卡片、被下一列
// 蓋住。由上往下：框線 1、把手 24、留白 8、標題 20、內容 76，合計
// 129px。內容最滿是平板欄窄、英文排名卡多折一行時；桌機不折行，只要
// 60。頁面最外層是粗體，估文字寬度須以粗體計。卡片加行或放大字級時
// 須一併核對。
const ROW_HEIGHT = 132;

interface Props {
  stats: LifetimeStatsResponse;
  channelId: string;
  initialLayout?: DashboardLayout | null;
}

interface ViewportState {
  width: number;
  isDraggable: boolean;
}

function isSameLayout(prevLayout: DashboardGridItem[], nextLayout: DashboardGridItem[]): boolean {
  if (prevLayout.length !== nextLayout.length) return false;

  for (let i = 0; i < prevLayout.length; i += 1) {
    const prev = prevLayout[i];
    const next = nextLayout[i];
    if (!prev || !next) return false;

    if (
      prev.i !== next.i ||
      prev.x !== next.x ||
      prev.y !== next.y ||
      prev.w !== next.w ||
      prev.h !== next.h ||
      prev.minW !== next.minW ||
      prev.maxW !== next.maxW ||
      prev.minH !== next.minH ||
      prev.maxH !== next.maxH
    ) {
      return false;
    }
  }

  return true;
}

/**
 * 手機（<768px）改單欄堆疊。桌機 12 欄版面在 360px
 * 寬容器下 w:3 卡片只剩約 64px，內容無法閱讀。依桌機 y、x 順序排，
 * 高度沿用，拿掉 minW/maxW 避免單欄被撐爆。
 */
export function toMobileLayout(layout: DashboardGridItem[]): DashboardGridItem[] {
  let nextY = 0;
  return [...layout]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((item) => {
      const mobileItem: DashboardGridItem = omitUndefined<DashboardGridItem>({
        i: item.i,
        x: 0,
        y: nextY,
        w: 1,
        h: item.h,
        minH: item.minH,
        maxH: item.maxH,
      });
      nextY += item.h;
      return mobileItem;
    });
}

function normalizeLayoutItems(items: unknown[]): DashboardGridItem[] {
  const normalized: DashboardGridItem[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") {
      continue;
    }

    const candidate = item as Partial<DashboardGridItem>;
    if (
      typeof candidate.i !== "string" ||
      typeof candidate.x !== "number" ||
      typeof candidate.y !== "number" ||
      typeof candidate.w !== "number" ||
      typeof candidate.h !== "number"
    ) {
      continue;
    }

    normalized.push(
      omitUndefined<DashboardGridItem>({
        i: candidate.i,
        x: candidate.x,
        y: candidate.y,
        w: candidate.w,
        h: candidate.h,
        minW: candidate.minW,
        maxW: candidate.maxW,
        minH: candidate.minH,
        maxH: candidate.maxH,
      })
    );
  }

  return normalized;
}

// legacy GridLayout 的型別定義與實際 props 不符，明確標出本元件用到的 props
const GridLayoutAny = GridLayout as unknown as React.ComponentType<{
  className?: string;
  layout: DashboardGridItem[];
  cols: number;
  rowHeight: number;
  width: number;
  isDraggable: boolean;
  isResizable: boolean;
  onLayoutChange: (newLayout: unknown) => void;
  draggableHandle: string;
  margin: [number, number];
  compactType: string;
  children: React.ReactNode;
}>;

// 由 FootprintDashboard 抽出（行為不變）。以 id 找容器元素，
// id 由 CardGridFrame 的 dashboard-container 提供，兩處須同步。
function useDashboardViewport(): ViewportState {
  const [viewport, setViewport] = useState<ViewportState>({
    width: 1200,
    isDraggable: true,
  });

  const updateViewport = useCallback((nextWidth: number) => {
    const nextIsDraggable = window.innerWidth >= 768;
    setViewport((prev) => {
      if (prev.width === nextWidth && prev.isDraggable === nextIsDraggable) {
        return prev;
      }
      return {
        width: nextWidth,
        isDraggable: nextIsDraggable,
      };
    });
  }, []);

  // Resize handler
  useEffect(() => {
    const handleResize = () => {
      const container = document.getElementById("dashboard-container");
      if (container) {
        updateViewport(container.offsetWidth);
      }
    };

    // Initial call
    handleResize();

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          updateViewport(entry.contentRect.width);
        }
      }
    });

    const container = document.getElementById("dashboard-container");
    if (container) resizeObserver.observe(container);

    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      resizeObserver.disconnect();
    };
  }, [updateViewport]);
  return viewport;
}

// 由 FootprintDashboard 抽出（JSX 逐字搬移，視覺不變）。
function FootprintHeader({ channelLabel, onReset }: { channelLabel: string; onReset: () => void }) {
  const t = useTranslations();
  return (
    <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-3 px-1">
      {/* 長頻道名須可斷行，否則手機整頁被撐寬、可橫向捲動 */}
      <h2 className="text-lg sm:text-xl font-bold text-white flex items-center gap-2 wrap-anywhere">
        <span className="bg-gradient-to-r from-purple-600 to-pink-600 dark:from-purple-400 dark:to-pink-400 bg-clip-text text-transparent">
          {t("footprint.yourFootprint", {
            channel: channelLabel,
          })}
        </span>
      </h2>

      <button
        onClick={onReset}
        className="text-xs text-slate-600 dark:text-slate-500 hover:text-white transition-colors px-3 py-1.5 rounded-full border border-slate-400 dark:border-slate-700 hover:bg-slate-800 self-start sm:self-auto"
      >
        {t("footprint.resetLayout")}
      </button>
    </div>
  );
}

const CARD_HIDDEN_SECTION: Record<string, string> = {
  "radar-chart": "radar",
  badges: "badges",
  "most-active-month": "monthlyAggregates",
  ranking: "rankings",
};

export const FootprintDashboard = ({ stats, channelId, initialLayout }: Props) => {
  const t = useTranslations();
  const hiddenSections = stats.hiddenSections ?? [];
  const isCardHidden = (key: string) =>
    hiddenSections.includes(CARD_HIDDEN_SECTION[key] as (typeof hiddenSections)[number]);
  // Ensure initialLayout is compatible or fallback to default
  const [layout, setLayout] = useState<DashboardGridItem[]>(() => {
    if (initialLayout && Array.isArray(initialLayout) && initialLayout.length > 0) {
      return initialLayout;
    }
    return DEFAULT_LAYOUT;
  });
  const viewport = useDashboardViewport();
  // 隱藏卡片不進格線（格線會丟掉無子元素的版面項目），存檔時
  // 依 id 併回，使用者版面不因暫時隱藏而遺失。
  const visibleLayout = layout.filter((item) => !isCardHidden(item.i));

  // Debounced save
  const saveLayout = useMemo(
    () =>
      debounce(async (newLayout: DashboardGridItem[]) => {
        try {
          // 欄位已由 handleLayoutChange 的 normalizeLayoutItems 正規化
          // （只留九欄位），不再重複 map 清理
          await saveDashboardLayout(channelId, newLayout);
        } catch (err) {
          console.error("Failed to save layout", err);
          // 只有 console 使用者看不到，補 toast；
          // 固定 id 讓 sonner 合併連續失敗，不洗版
          toast.error(t("footprint.saveLayoutError"), { id: "footprint-save-error" });
        }
      }, 2000),
    [channelId, t]
  );

  // Cancel debounce on unmount
  useEffect(() => {
    return () => {
      // 卸載時 flush 待送存檔，不遺失拖曳調整
      void saveLayout.flush();
    };
  }, [saveLayout]);

  const isMobile = !viewport.isDraggable;
  const mobileLayout = useMemo(() => toMobileLayout(visibleLayout), [visibleLayout]);

  const handleLayoutChange = useCallback(
    (newLayout: unknown) => {
      // 手機單欄是衍生版面，不可寫回 state 或存檔覆蓋桌機佈局
      if (isMobile || !Array.isArray(newLayout)) {
        return;
      }

      const visibleNext = normalizeLayoutItems(newLayout);
      if (visibleNext.length === 0) {
        return;
      }
      // 併回隱藏卡片的原版面項目再存檔。
      const nextLayout = [...visibleNext, ...layout.filter((item) => isCardHidden(item.i))];

      setLayout((prev) => {
        if (isSameLayout(prev, nextLayout)) {
          return prev;
        }
        void saveLayout(nextLayout);
        return nextLayout;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isCardHidden 只依 hiddenSections
    [saveLayout, isMobile, layout, hiddenSections]
  );

  const handleReset = async () => {
    if (confirm(t("footprint.confirmReset"))) {
      try {
        // 先等已送出/待送存檔完成再 DELETE，避免舊版面存回
        await saveLayout.flush();
        saveLayout.cancel();
        await resetDashboardLayout(channelId);
        setLayout(DEFAULT_LAYOUT);
      } catch (err) {
        console.error("Failed to reset layout", err);
        // 重置失敗補 toast，不要讓使用者以為已重置
        toast.error(t("footprint.resetLayoutError"));
      }
    }
  };

  if (hiddenSections.includes("footprint")) {
    return (
      <div className="theme-card p-8 text-center space-y-2">
        <h2 className="text-xl font-bold theme-text-primary">{t("footprint.disabledTitle")}</h2>
        <p className="theme-text-muted text-sm">{t("footprint.disabledDesc")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <FootprintHeader
        channelLabel={stats.channelDisplayName || stats.channelName}
        onReset={handleReset}
      />

      <CardGridFrame enabled={!isMobile} layout={visibleLayout} onLayoutChange={handleLayoutChange}>
        <GridLayoutAny
          className="layout"
          layout={isMobile ? mobileLayout : visibleLayout}
          cols={isMobile ? 1 : GRID_COLS}
          rowHeight={ROW_HEIGHT}
          width={viewport.width}
          isDraggable={viewport.isDraggable}
          isResizable={viewport.isDraggable}
          onLayoutChange={handleLayoutChange}
          draggableHandle=".drag-handle"
          margin={[16, 16]}
          compactType="vertical"
        >
          <div key="total-watch-time" data-card-id="total-watch-time" className="h-full">
            <TotalWatchTimeCard minutes={stats.lifetimeStats.watchTime.totalMinutes} />
          </div>
          <div key="total-messages" data-card-id="total-messages" className="h-full">
            <TotalMessagesCard
              count={stats.lifetimeStats.messages.totalMessages}
              chatCount={stats.lifetimeStats.messages.chatMessages}
              hideChatRatio={hiddenSections.includes("interactions")}
            />
          </div>
          <div key="tracking-days" data-card-id="tracking-days" className="h-full">
            <TrackingDaysCard
              days={stats.lifetimeStats.loyalty.trackingDays}
              startDate={stats.lifetimeStats.watchTime.firstWatchedAt}
            />
          </div>
          <div key="streak" data-card-id="streak" className="h-full">
            <StreakCard
              current={stats.lifetimeStats.loyalty.currentStreakDays}
              longest={stats.lifetimeStats.loyalty.longestStreakDays}
            />
          </div>

          {!isCardHidden("radar-chart") && (
            <div key="radar-chart" data-card-id="radar-chart" className="h-full">
              <RadarChartCard scores={stats.radarScores} />
            </div>
          )}
          {!isCardHidden("badges") && (
            <div key="badges" data-card-id="badges" className="h-full">
              <BadgesCard badges={stats.badges} />
            </div>
          )}

          {!isCardHidden("most-active-month") && (
            <div key="most-active-month" data-card-id="most-active-month" className="h-full">
              <MostActiveMonthCard
                month={stats.lifetimeStats.activity.mostActiveMonth}
                count={stats.lifetimeStats.activity.mostActiveMonthCount}
              />
            </div>
          )}
          {!isCardHidden("ranking") && (
            <div key="ranking" data-card-id="ranking" className="h-full">
              <RankingCard
                watchPercentile={stats.lifetimeStats.rankings.watchTimePercentile}
                msgPercentile={stats.lifetimeStats.rankings.messagePercentile}
              />
            </div>
          )}
          <div key="avg-session" data-card-id="avg-session" className="h-full">
            <AvgSessionCard minutes={stats.lifetimeStats.watchTime.avgSessionMinutes} />
          </div>
        </GridLayoutAny>
      </CardGridFrame>
    </div>
  );
};
