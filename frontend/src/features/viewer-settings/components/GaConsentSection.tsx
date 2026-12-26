"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  GA_CONSENT_EVENT,
  GA_CONSENT_STORAGE_KEY,
  grantGaConsent,
  revokeGaConsent,
} from "@/components/GoogleAnalyticsGate";
import { PrivacyToggleRow } from "./PrivacyToggleRow";

/**
 * GA 同意開關（與資料收集同意分開的目的）：只在 build 時設定了
 * GA ID 才顯示；預設關，開啟才載入，關閉立即停用並刪 cookie。
 */
export function GaConsentSection() {
  const t = useTranslations();
  const gaId = process.env.NEXT_PUBLIC_GA_ID;
  const [granted, setGranted] = useState(false);

  useEffect(() => {
    const sync = () => setGranted(localStorage.getItem(GA_CONSENT_STORAGE_KEY) === "granted");
    sync();
    // 橫幅「接受全部」也會授權 GA，設定頁開關要跟著更新
    window.addEventListener(GA_CONSENT_EVENT, sync);
    return () => window.removeEventListener(GA_CONSENT_EVENT, sync);
  }, []);

  if (!gaId) return null;

  const handleToggle = () => {
    if (granted) {
      revokeGaConsent(gaId);
      setGranted(false);
    } else {
      grantGaConsent(gaId);
      setGranted(true);
    }
  };

  return (
    <section className="theme-card p-6">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.privacy.gaTitle")}
      </h2>
      <PrivacyToggleRow
        label={t("settings.privacy.gaToggle")}
        description={t("settings.privacy.gaDesc")}
        checked={granted}
        disabled={false}
        busy={false}
        onToggle={handleToggle}
      />
    </section>
  );
}
