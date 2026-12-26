import { MessageStatsSummary as SummaryType } from "@/lib/api/viewer";
import { MessageSquare, Calendar, ChevronRight, Hash } from "lucide-react";
import { useTranslations, useLocale } from "next-intl";
import { formatDateOrDash } from "@/lib/utils/format-date";

interface MessageStatsSummaryProps {
  summary: SummaryType;
  isLoading?: boolean;
  hideFrequency?: boolean;
}

export function MessageStatsSummary({
  summary,
  isLoading,
  hideFrequency,
}: MessageStatsSummaryProps) {
  const t = useTranslations();
  const locale = useLocale();

  if (isLoading) {
    return (
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="rounded-xl border border-border bg-card text-card-foreground shadow p-6 animate-pulse h-32"
          />
        ))}
      </div>
    );
  }

  const items = [
    {
      title: t("stats.totalMessages"),
      value: summary.totalMessages.toLocaleString(),
      icon: MessageSquare,
      description: t("stats.totalInPeriod"),
    },
    {
      title: t("stats.avgPerStream"),
      value: summary.avgMessagesPerStream.toLocaleString(),
      icon: Hash,
      description: t("stats.avgInteractionsDesc"),
    },
    {
      title: t("stats.mostActiveDate"),
      value: summary.mostActiveDate || "-",
      icon: Calendar,
      description: summary.mostActiveDate
        ? `${summary.mostActiveDateCount} ${t("stats.messagesUnit")}`
        : t("stats.noData"),
    },
    {
      title: t("stats.recentMessage"),
      // lastMessageAt 只有日期，只顯示日期不假裝時間戳
      value: formatDateOrDash(summary.lastMessageAt, locale, "UTC"),
      icon: ChevronRight,
      description: "",
    },
  ];

  const visibleItems = hideFrequency ? items.filter((_, i) => i === 0 || i === 3) : items;
  return (
    <section
      className="grid gap-4 md:grid-cols-2 lg:grid-cols-4"
      aria-label="Message Statistics Summary"
    >
      {visibleItems.map((item, index) => (
        <div
          key={index}
          className="rounded-xl border border-border bg-card text-card-foreground shadow"
        >
          <div className="p-6 flex flex-row items-center justify-between space-y-0 pb-2">
            <h3 className="tracking-tight text-sm font-medium">{item.title}</h3>
            <item.icon className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="p-6 pt-0">
            <div className="text-2xl font-bold">{item.value}</div>
            <p className="text-xs text-muted-foreground">{item.description}</p>
          </div>
        </div>
      ))}
    </section>
  );
}
