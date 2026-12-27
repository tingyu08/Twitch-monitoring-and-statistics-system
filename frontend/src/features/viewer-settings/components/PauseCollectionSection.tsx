"use client";

import { useTranslations } from "next-intl";
import { PrivacyToggleRow } from "./PrivacyToggleRow";

interface PauseCollectionSectionProps {
  pauseCollection: boolean;
  pauseSaving: boolean;
  pauseLoaded: boolean;
  pauseLoadError: boolean;
  onToggle: () => void;
}

/** Pause Collection Section（暫停收集開關：等同撤回收集同意，獨立存檔，不隨十項隱私開關變動） */
export function PauseCollectionSection({
  pauseCollection,
  pauseSaving,
  pauseLoaded,
  pauseLoadError,
  onToggle,
}: PauseCollectionSectionProps) {
  const t = useTranslations();
  return (
    <section className="theme-card p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.privacy.pauseTitle")}
      </h2>
      <PrivacyToggleRow
        label={t("settings.privacy.pauseCollection")}
        description={t("settings.privacy.pauseCollectionDesc")}
        checked={pauseCollection}
        disabled={!pauseLoaded}
        busy={pauseSaving}
        onToggle={onToggle}
      >
        {pauseLoadError && (
          <div role="alert" className="text-red-700 dark:text-red-200 text-xs mt-1">
            {t("settings.privacy.pauseLoadError")}
          </div>
        )}
      </PrivacyToggleRow>
    </section>
  );
}
