"use client";

import { useLocale, useTranslations } from "next-intl";
import type { DataSummary } from "../types";

interface DataSummarySectionProps {
  dataSummary: DataSummary | null;
  privacyLoading: boolean;
}

export function DataSummarySection({ dataSummary, privacyLoading }: DataSummarySectionProps) {
  const t = useTranslations();
  const locale = useLocale();

  // 日期格式跟隨目前語系，不再寫死 zh-TW。
  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "-";
    return new Date(dateStr).toLocaleDateString(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  return (
    <section className="theme-card p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.dataSummary.title")}
      </h2>
      {privacyLoading ? (
        <p className="theme-text-muted">{t("common.loading")}</p>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
          <div className="p-3 sm:p-4 bg-gradient-to-br from-blue-500/20 to-blue-600/10 rounded-xl border border-blue-500/20 text-center">
            <p className="text-xl sm:text-2xl font-bold text-blue-700 dark:text-blue-400">
              {dataSummary?.totalMessages.toLocaleString() ?? "-"}
            </p>
            <p className="text-xs sm:text-sm text-blue-800 dark:text-blue-300/70">
              {t("settings.dataSummary.totalMessages")}
            </p>
          </div>
          <div className="p-3 sm:p-4 bg-gradient-to-br from-purple-500/20 to-purple-600/10 rounded-xl border border-purple-500/20 text-center">
            <p className="text-xl sm:text-2xl font-bold text-purple-700 dark:text-purple-400">
              {dataSummary?.channelCount ?? "-"}
            </p>
            <p className="text-xs sm:text-sm text-purple-800 dark:text-purple-300/70">
              {t("settings.dataSummary.followedChannels")}
            </p>
          </div>
          <div className="p-3 sm:p-4 bg-gradient-to-br from-pink-500/20 to-pink-600/10 rounded-xl border border-pink-500/20 text-center">
            <p className="text-xs sm:text-sm font-medium text-pink-800 dark:text-pink-400">
              {formatDate(dataSummary?.dateRange.oldest ?? null)}
            </p>
            <p className="text-xs sm:text-sm text-pink-800 dark:text-pink-300/70">
              {t("settings.dataSummary.oldestRecord")}
            </p>
          </div>
          <div className="p-3 sm:p-4 bg-gradient-to-br from-emerald-500/20 to-emerald-600/10 rounded-xl border border-emerald-500/20 text-center">
            <p className="text-xs sm:text-sm font-medium text-emerald-800 dark:text-emerald-400">
              {formatDate(dataSummary?.dateRange.newest ?? null)}
            </p>
            <p className="text-xs sm:text-sm text-emerald-800 dark:text-emerald-300/70">
              {t("settings.dataSummary.newestRecord")}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
