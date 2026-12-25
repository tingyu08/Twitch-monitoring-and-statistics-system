"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  streamerDashboardKeys,
  type ChartGranularity,
  type ChartRange,
} from "@/features/streamer-dashboard/hooks/useChartData";
import { authLogger } from "@/lib/logger";
import { fetchWithRefresh } from "@/lib/api/httpClient";
import type { StreamerInfo } from "@/lib/api/auth";
import type {
  HeatmapResponse,
  SubscriptionTrendResponse,
  TimeSeriesResponse,
  StreamerSummary,
} from "@/lib/api/streamer";

// 第 6 輪審查 DB：首次載入 bootstrap 的逾時上限
const BOOTSTRAP_TIMEOUT_MS = 15_000;

// 第 6 輪審查 AAL：自 streamer/page.tsx 抽出，effect 逐字搬移。
// 注意：下方預填鍵的 30d/day 必須等於頁面的初始 chartRange/granularity，
// 不一致時預填會默默失效（各 query 改以自己的鍵重抓）。
export function useStreamerBootstrap(user: StreamerInfo | null): boolean {
  const queryClient = useQueryClient();
  const [bootstrapLoaded, setBootstrapLoaded] = useState(false);

  useEffect(() => {
    if (!user) return;

    let cancelled = false;
    const bootstrapChartRange: ChartRange = "30d";
    const bootstrapGranularity: ChartGranularity = "day";
    const bootstrapSubsRange: ChartRange = "30d";

    const fetchBootstrap = async () => {
      setBootstrapLoaded(false);
      try {
        // 第 6 輪審查 DB：首次載入加逾時（route handler 上游 10 秒 + 緩衝），
        // 逾時走下方 catch 的降級路徑，由各圖表 query 自行重抓，不卡住整頁。
        const response = await fetchWithRefresh(`/api/streamer/dashboard`, {
          credentials: "include",
          signal: AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS),
        });

        if (!response.ok) {
          throw new Error(`Dashboard bootstrap failed: ${response.status}`);
        }

        const data: {
          summary: StreamerSummary;
          timeSeries: TimeSeriesResponse;
          heatmap: HeatmapResponse;
          subscriptionTrend: SubscriptionTrendResponse;
        } = await response.json();

        if (cancelled) return;

        // 第 6 輪審查 UH：setQueryData 預填寫入新鮮時間戳，staleTime
        // 30 秒內各 hook 掛載不重抓（取代 SWR bootstrapSeededAt 補丁）；
        // summary 一併預填，不再由 StreamSummaryCards 自抓重複請求。
        if (data.summary) {
          queryClient.setQueryData(
            streamerDashboardKeys.summary(bootstrapChartRange),
            data.summary
          );
        }
        queryClient.setQueryData(
          streamerDashboardKeys.timeSeries(bootstrapChartRange, bootstrapGranularity),
          data.timeSeries.data
        );
        queryClient.setQueryData(streamerDashboardKeys.heatmap(bootstrapChartRange), data.heatmap);
        queryClient.setQueryData(
          streamerDashboardKeys.subscriptionTrend(bootstrapSubsRange),
          data.subscriptionTrend
        );
        setBootstrapLoaded(true);
      } catch (err) {
        authLogger.warn("Dashboard bootstrap failed", err);
        if (!cancelled) {
          setBootstrapLoaded(true);
          // 降級：標記失效讓已啟用的各 query 自行重抓（含 summary）。
          void queryClient.invalidateQueries({ queryKey: ["streamer"] });
        }
      }
    };

    void fetchBootstrap();

    return () => {
      cancelled = true;
    };
  }, [user, queryClient]);

  return bootstrapLoaded;
}
