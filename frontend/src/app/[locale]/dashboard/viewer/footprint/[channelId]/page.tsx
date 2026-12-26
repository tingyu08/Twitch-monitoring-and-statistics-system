"use client";

import React, { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useParams, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { getLifetimeStats, LifetimeStatsResponse } from "@/lib/api/lifetime-stats";
import { getDashboardLayout, DashboardLayout } from "@/lib/api/dashboard-layout";
import { useAuthSession } from "@/features/auth/AuthContext";

import { isViewer } from "@/lib/api/auth";
// ABQ：直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";

// ABQ：footprint 載入文案用 common.loading（原硬編英文），高度對齊
// FootprintDashboard 容器 min-h-[500px]（實際版面更高，殘餘）
function FootprintLoading() {
  const t = useTranslations();
  return <ChartLoading message={t("common.loading")} className="theme-card min-h-[500px]" />;
}

// ABX：局部 error boundary，chunk 失敗時頁首/麵包屑保留、錯誤卡
// 同 fallback 的 theme-card min-h-[500px]
const FootprintDashboard = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/FootprintDashboard").then(
        (mod) => mod.FootprintDashboard
      ),
    {
      ssr: false,
      loading: () => <FootprintLoading />,
    }
  ),
  "footprint",
  "theme-card min-h-[500px]",
  ["stats"]
);

export default function ViewerFootprintPage() {
  const t = useTranslations();
  const params = useParams();
  const router = useRouter();
  const channelId = params.channelId as string;
  const { user, loading: authLoading, authUnknown } = useAuthSession();

  const [stats, setStats] = useState<LifetimeStatsResponse | null>(null);
  const [layout, setLayout] = useState<DashboardLayout | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchData = async () => {
      if (authLoading) return;

      if (!user || !isViewer(user)) {
        setLoading(false);
        return;
      }

      try {
        setLoading(true);
        const vId = user.viewerId || "me";
        const [statsData, layoutData] = await Promise.all([
          getLifetimeStats(vId, channelId),
          getDashboardLayout(channelId),
        ]);

        setStats(statsData);
        setLayout(layoutData);
      } catch (err) {
        console.error(err);
        setError(t("common.loadDataFailed"));
      } finally {
        setLoading(false);
      }
    };

    void fetchData();
  }, [channelId, user, authLoading, t]);

  // ACQ（ACL 殘餘）：authUnknown 重試成功那一幀，user 已是 viewer
  // 但 effect 還沒跑 setLoading(true)、stats 仍 null，舊條件落入
  // 下方「無資料」閃一幀。衍生 awaitingStats 把這幀併入載入中；
  // getLifetimeStats 成功必回物件（validate 守衛），失敗進 error，
  // 不會無限 spinner。非 viewer 維持原「無資料」。
  const awaitingStats = !!user && isViewer(user) && !stats && !error;
  if (loading || authLoading || awaitingStats) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="theme-text-secondary animate-pulse">{t("common.loading")}</div>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-900 via-purple-900 to-slate-900">
        <div className="text-purple-300/70">
          {authUnknown ? t("common.authUnknownRetry") : t("common.login")}
        </div>
      </main>
    );
  }

  if (error || !stats) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center theme-text-primary p-8">
        <h1 className="text-2xl font-bold theme-text-secondary mb-2">{t("channel.noData")}</h1>
        <p className="theme-text-muted mb-4">{error || t("channel.noData")}</p>
        <button
          onClick={() => window.location.reload()}
          className="px-4 py-2 theme-btn-primary rounded-xl transition"
        >
          {t("common.retry")}
        </button>
      </main>
    );
  }

  return (
    <div className="theme-main-bg theme-text-primary">
      {/* ZZ：外層改 div、內容區改 main，使麵包屑 header 成 banner 地標 */}
      {/* Header Bar */}
      <header className="border-b border-purple-300 dark:border-white/10 backdrop-blur-md bg-white/70 dark:bg-black/20 sticky top-0 z-40">
        <div className="max-w-[1600px] mx-auto px-4 py-3 flex items-center gap-2 text-sm theme-text-secondary">
          <button
            onClick={() => router.push("/dashboard/viewer")}
            className="hover:text-purple-600 dark:hover:text-purple-400 transition-colors"
          >
            {t("nav.viewerDashboard")}
          </button>
          <span>/</span>
          <button
            onClick={() => router.push(`/dashboard/viewer/${channelId}`)}
            className="hover:text-purple-600 dark:hover:text-purple-400 transition-colors"
          >
            {stats.channelDisplayName || stats.channelName}
          </button>
          <span>/</span>
          <span className="theme-text-primary">{t("channel.viewFootprint")}</span>
        </div>
      </header>

      <main className="p-3 sm:p-4 lg:p-6 max-w-[1600px] mx-auto pb-20">
        {/* Page Header */}
        <section className="mb-6 sm:mb-8 theme-header-card p-4 sm:p-6">
          <h1 className="text-2xl sm:text-3xl theme-text-gradient mb-2 tracking-tight">
            {t("footprint.title")}
          </h1>
          <p className="theme-text-secondary text-sm sm:text-base">
            {t("footprint.subtitle", {
              channel: stats.channelDisplayName || stats.channelName,
            })}
          </p>
        </section>

        <FootprintDashboard stats={stats} channelId={channelId} initialLayout={layout} />
      </main>
    </div>
  );
}
