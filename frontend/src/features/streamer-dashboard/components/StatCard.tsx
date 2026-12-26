import { useId } from "react";
import { useTranslations } from "next-intl";

interface StatCardProps {
  title: string;
  value: string | number;
  unit: string;
  subtitle?: string;
  isEstimated?: boolean;
}

export function StatCard({ title, value, unit, subtitle, isEstimated }: StatCardProps) {
  const t = useTranslations("common");
  const titleId = useId();
  const valueId = useId();

  return (
    <article
      className="theme-card p-6 hover:border-purple-500 transition-colors"
      role="region"
      aria-labelledby={titleId}
      aria-describedby={valueId}
    >
      <div className="flex items-start justify-between mb-2">
        <h3 id={titleId} className="text-sm font-medium theme-text-secondary">
          {title}
        </h3>
        {isEstimated && (
          <span
            className="px-2 py-1 text-xs bg-yellow-50 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-400 rounded border border-yellow-300 dark:border-yellow-700"
            role="status"
            aria-label={t("estimatedValue")}
          >
            {t("estimated")}
          </span>
        )}
      </div>

      <div className="flex items-baseline gap-2 mb-1" aria-live="polite">
        <span
          id={valueId}
          className="text-4xl font-bold theme-text-primary"
          aria-label={`${value} ${unit}`}
        >
          {value}
        </span>
        <span className="text-lg theme-text-muted" aria-hidden="true">
          {unit}
        </span>
      </div>

      {subtitle && (
        <p className="text-xs theme-text-muted mt-2" aria-label={subtitle}>
          {subtitle}
        </p>
      )}
    </article>
  );
}
