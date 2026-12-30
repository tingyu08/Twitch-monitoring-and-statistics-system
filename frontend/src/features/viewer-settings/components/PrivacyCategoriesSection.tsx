"use client";

import { useTranslations } from "next-intl";
import { privacyCategories } from "../config/privacyCategories.config";
import type { PrivacySettings } from "../types";
import type { ConsentCollectKey } from "@/lib/api/privacy";
import { LoadErrorNotice } from "./LoadErrorNotice";
import { PrivacyToggleRow } from "./PrivacyToggleRow";

interface PrivacyCategoriesSectionProps {
  settings: PrivacySettings;
  isSaving: boolean;
  consentLoaded: boolean;
  consentLoadError: boolean;
  onRetryLoad: () => void;
  retryingLoad: boolean;
  hasConsent?: boolean | null;
  confirmingConsent?: boolean;
  onConfirmConsent?: () => void;
  onToggle: (key: ConsentCollectKey) => void;
}

/** 隱私開關區：收集開關停收、顯示開關遮罩隱藏，兩者都生效。 */
export function PrivacyCategoriesSection({
  settings,
  isSaving,
  consentLoaded,
  consentLoadError,
  onRetryLoad,
  retryingLoad,
  hasConsent = true,
  confirmingConsent = false,
  onConfirmConsent,
  onToggle,
}: PrivacyCategoriesSectionProps) {
  const t = useTranslations();
  return (
    <section className="theme-card p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.privacy.title")}
      </h2>
      {/* 同意設定載入失敗提示 */}
      {hasConsent === false && (
        <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-300 dark:border-yellow-700 rounded-lg p-4 mb-4">
          <h3 className="font-semibold theme-text-primary">
            {t("settings.privacy.consentPendingTitle")}
          </h3>
          <p className="theme-text-muted text-sm mt-1">
            {t("settings.privacy.consentPendingDesc")}
          </p>
          <button
            type="button"
            onClick={onConfirmConsent}
            disabled={confirmingConsent || !consentLoaded}
            className="mt-3 px-5 py-2 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors"
          >
            {confirmingConsent
              ? t("settings.privacy.confirmingConsent")
              : t("settings.privacy.confirmConsent")}
          </button>
        </div>
      )}
      {consentLoadError && (
        <LoadErrorNotice
          message={t("settings.privacy.consentLoadError")}
          onRetry={onRetryLoad}
          retrying={retryingLoad}
          className="text-sm mb-4"
        />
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
                  disabled={!consentLoaded}
                  busy={isSaving}
                  onToggle={() => onToggle(setting.key)}
                >
                  <div className="theme-text-muted text-xs mt-1">
                    {t(
                      setting.effect === "collect"
                        ? "settings.privacy.collectEffect"
                        : "settings.privacy.displayEffect"
                    )}
                  </div>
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
