"use client";

import { useTranslations } from "next-intl";
import { privacyCategories } from "../config/privacyCategories.config";
import type { PrivacySettings } from "../types";
import type { ConsentCollectKey } from "@/lib/api/privacy";
import { PrivacyToggleRow } from "./PrivacyToggleRow";

interface PrivacyCategoriesSectionProps {
  settings: PrivacySettings;
  isSaving: boolean;
  consentLoaded: boolean;
  consentLoadError: boolean;
  onToggle: (key: ConsentCollectKey) => void;
}

/** Privacy Settings Section (New 2.5 Features)；8 個尚未生效開關原樣搬移。 */
export function PrivacyCategoriesSection({
  settings,
  isSaving,
  consentLoaded,
  consentLoadError,
  onToggle,
}: PrivacyCategoriesSectionProps) {
  const t = useTranslations();
  return (
    <section className="theme-card p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.privacy.title")}
      </h2>
      {/* 同意設定載入失敗提示 */}
      {consentLoadError && (
        <div role="alert" className="text-red-700 dark:text-red-200 text-sm mb-4">
          {t("settings.privacy.consentLoadError")}
        </div>
      )}
      <div className="space-y-6">
        {privacyCategories.map((category) => (
          <div
            key={category.id}
            className="bg-purple-50/50 dark:bg-white/5 rounded-lg p-6 space-y-4 border border-purple-100 dark:border-white/5"
          >
            <div>
              <h3 className="text-lg font-semibold theme-text-primary">
                {t(`settings.privacy.${category.id}`)}
              </h3>
              <p className="theme-text-muted text-sm">{t(`settings.privacy.${category.id}Desc`)}</p>
            </div>

            <div className="space-y-3">
              {category.settings.map((setting) => (
                <PrivacyToggleRow
                  key={setting.key}
                  label={t(`settings.privacy.${setting.key}`)}
                  description={t(`settings.privacy.${setting.key}Desc`)}
                  checked={!!settings[setting.key]}
                  disabled={!setting.enforced || !consentLoaded}
                  busy={isSaving}
                  onToggle={() => onToggle(setting.key)}
                >
                  {!setting.enforced && (
                    <div className="theme-text-muted text-xs mt-1">
                      {t("settings.privacy.notYetEffective")}
                    </div>
                  )}
                  {consentLoaded && !settings[setting.key] && (
                    <div className="text-yellow-800 dark:text-yellow-400 text-xs mt-1">
                      ⚠️ {t(`settings.privacy.${setting.key}Impact`)}
                    </div>
                  )}
                </PrivacyToggleRow>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
