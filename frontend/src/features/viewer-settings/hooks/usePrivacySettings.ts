"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { viewerApi } from "@/lib/api/viewer";
import {
  getConsentSettings,
  updateConsentSetting,
  updateConsentSettings,
  type ConsentCollectKey,
  type ConsentSettingsResponse,
  type PrivacySettingsResponse,
} from "@/lib/api/privacy";
import { CONSENT_GRANTED_EVENT } from "@/lib/consent-event";
import { scheduleMessageClear } from "../settingsMessage";
import type { PrivacySettings, SetSettingsMessage, SettingsMessage } from "../types";
import type { PrivacyDataSource } from "./usePrivacyData";

/**
 * 橫幅「接受全部」在設定頁上完成時，後端已十項全開；不重抓
 * 會繼續顯示未同意與全關草稿，再按確認會蓋掉剛才的選擇。
 */
function useConsentGrantedInvalidation(queryClient: ReturnType<typeof useQueryClient>) {
  useEffect(() => {
    const onGranted = () => {
      void queryClient.invalidateQueries({ queryKey: ["viewer", "privacy-data"] });
    };
    window.addEventListener(CONSENT_GRANTED_EVENT, onGranted);
    return () => window.removeEventListener(CONSENT_GRANTED_EVENT, onGranted);
  }, [queryClient]);
}

/** 暫停收集開關（等同撤回收集同意），獨立載入與存檔。 */
function usePauseCollection(source: PrivacyDataSource, setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const [pauseCollection, setPauseCollection] = useState(false);
  const [pauseSaving, setPauseSaving] = useState(false);
  // 以前 privacy settings 讀取失敗都靜默吞掉，開關顯示預設值
  // （未暫停），使用者會依錯誤狀態操作。改成記錄是否載入成功：
  // 未成功（載入中或失敗）時停用對應操作，失敗時顯示錯誤。
  const [pauseLoaded, setPauseLoaded] = useState(false);
  const [pauseLoadError, setPauseLoadError] = useState(false);
  // 儲存中防重入第二層，理由同 consentSavingRef。
  const pauseSavingRef = useRef(false);

  const applyPauseData = (privacySettings: PrivacySettingsResponse | null) => {
    // getPrivacySettings 失敗回 null（不 throw），要明確判斷。
    if (privacySettings && typeof privacySettings.pauseCollection === "boolean") {
      setPauseCollection(privacySettings.pauseCollection);
      setPauseLoaded(true);
      setPauseLoadError(false);
    } else {
      setPauseLoadError(true);
    }
  };

  const privacyDataUpdatedAt = source.dataUpdatedAt;
  useEffect(() => {
    if (source.data) applyPauseData(source.data.privacySettings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  // 整批載入拋錯：視為未載入。
  const privacyErrorUpdatedAt = source.errorUpdatedAt;
  useEffect(() => {
    if (source.isError) setPauseLoadError(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  const retryPauseLoad = async () => {
    if (pauseLoadError) applyPauseData(await viewerApi.getPrivacySettings());
  };

  // 切換改 useMutation（retry 預設 0，不自動重送 POST/PATCH）。
  const pauseCollectionMutation = useMutation({
    mutationFn: (value: boolean) => viewerApi.updatePrivacySettings(value),
  });

  const handlePauseToggle = async () => {
    // 狀態未載入成功時不可切換（不知道目前值）。
    if (!pauseLoaded) return;
    if (pauseSavingRef.current) return;
    pauseSavingRef.current = true;
    const newValue = !pauseCollection;
    setPauseCollection(newValue);

    setPauseSaving(true);
    let message: SettingsMessage | null = null;
    try {
      const result = await pauseCollectionMutation.mutateAsync(newValue);
      // API 失敗回 null，不檢查會誤報已儲存，
      // 使用者以為停止收集、後端其實還在收。
      if (!result || result.success !== true) {
        throw new Error("update privacy settings failed");
      }
      message = { type: "success", text: t("settings.dataManagement.settingsSaved") };
      setMessage(message);
    } catch (error) {
      // 回滾
      setPauseCollection(!newValue);
      message = { type: "error", text: t("settings.dataManagement.settingsSaveFailed") };
      setMessage(message);
    } finally {
      pauseSavingRef.current = false;
      setPauseSaving(false);
      if (message) scheduleMessageClear(setMessage, message, 3000);
    }
  };

  return {
    pauseCollection,
    pauseSaving,
    pauseLoaded,
    pauseLoadError,
    handlePauseToggle,
    retryPauseLoad,
  };
}

/**
 * 同意設定與暫停收集開關（自 page.tsx 拆出）。
 * 狀態由 usePrivacyData 的單一 query 結果同步，同步語意與拆分前相同：
 * 只有拿到 settings 物件才算載入成功，未載入成功時停用對應操作。
 */
export function usePrivacySettings(source: PrivacyDataSource, setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const pause = usePauseCollection(source, setMessage);
  const [settings, setSettings] = useState<PrivacySettings>({});
  const [isSaving, setIsSaving] = useState(false);
  // pref/status 讀取失敗或載入中時 settings 是 {}，各開關顯示
  // 「關閉」且可點，但實際預設是全開，會誤導使用者。pauseCollection：
  // 未載入成功時停用開關、不顯示 Impact 警告，失敗時顯示錯誤。
  const [consentLoaded, setConsentLoaded] = useState(false);
  // 儲存中防重入第二層（第一層是開關 aria-disabled+guard）。
  // state guard 擋不住同 tick 程式化連點，ref 同步上鎖；放開與
  // setIsSaving(false) 同步、中間不插 await，避免舊 closure 重入。
  const consentSavingRef = useRef(false);
  const [consentLoadError, setConsentLoadError] = useState(false);
  // 未完成明確同意時開關是本機草稿（初始全關，不預先勾選）：
  // 切換只改草稿，按確認才 PATCH 完整十項再 POST 同意確認。
  const [hasConsent, setHasConsent] = useState<boolean | null>(null);
  const [confirmingConsent, setConfirmingConsent] = useState(false);

  const applyConsentData = (consentData: ConsentSettingsResponse | null) => {
    // 只有拿到 settings 物件才算載入成功。
    if (consentData && consentData.settings && typeof consentData.settings === "object") {
      setHasConsent(consentData.hasConsent);
      // 未同意：草稿全關，不沿用 DB 預設全開（預先勾選無效）。
      setSettings(
        consentData.hasConsent
          ? consentData.settings
          : Object.fromEntries(
              Object.keys(consentData.settings)
                .filter((key) => key.startsWith("collect"))
                .map((key) => [key, false])
            )
      );
      setConsentLoaded(true);
      setConsentLoadError(false);
    } else {
      setConsentLoadError(true);
    }
  };

  const privacyDataUpdatedAt = source.dataUpdatedAt;
  useEffect(() => {
    if (source.data) applyConsentData(source.data.consentData);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  useConsentGrantedInvalidation(queryClient);

  // 整批載入拋錯：視為未載入。
  const privacyErrorUpdatedAt = source.errorUpdatedAt;
  useEffect(() => {
    if (source.isError) setConsentLoadError(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  const retryConsentLoad = async () => {
    if (consentLoadError) applyConsentData(await getConsentSettings().catch(() => null));
  };

  // 切換改 useMutation（retry 預設 0，不自動重送 POST/PATCH）。
  const toggleConsentMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: boolean }) =>
      updateConsentSetting(key, value),
  });

  // 切換設定
  const handleToggle = async (key: ConsentCollectKey) => {
    // 狀態未載入成功時不可切換（不知道目前值）。
    if (!consentLoaded) return;
    if (hasConsent === false) {
      // 草稿模式：只改本機狀態，確認時才送出。
      setSettings({ ...settings, [key]: !settings[key] });
      return;
    }
    if (consentSavingRef.current) return;
    consentSavingRef.current = true;
    const newValue = !settings[key];
    const newSettings = { ...settings, [key]: newValue };
    setSettings(newSettings);

    setIsSaving(true);
    let message: SettingsMessage | null = null;
    try {
      await toggleConsentMutation.mutateAsync({ key, value: newValue });
      // 開關變更後舊遮罩結果不可閃現：直接移除頻道詳細快取。
      queryClient.removeQueries({ queryKey: ["viewer", "channel-detail"] });

      message = { type: "success", text: t("settings.dataManagement.settingsSaved") };
      setMessage(message);
    } catch (error) {
      // 回滾
      setSettings(settings);
      message = { type: "error", text: t("settings.dataManagement.settingsSaveFailed") };
      setMessage(message);
    } finally {
      consentSavingRef.current = false;
      setIsSaving(false);
      if (message) scheduleMessageClear(setMessage, message, 3000);
    }
  };

  const handleConfirmConsent = async () => {
    if (hasConsent !== false || confirmingConsent) return;
    setConfirmingConsent(true);
    let message: SettingsMessage | null = null;
    try {
      // 兩步：先 PATCH 完整十項，再 POST 同意確認。第二步失敗
      // 仍是未同意、收集閘門擋住，不會誤收。
      const draft = Object.fromEntries(
        Object.entries(settings).filter(([key]) => key.startsWith("collect"))
      ) as Partial<Record<ConsentCollectKey, boolean>>;
      await updateConsentSettings(draft);
      await viewerApi.submitConsent(true, 2);
      queryClient.removeQueries({ queryKey: ["viewer", "channel-detail"] });
      setHasConsent(true);
      window.dispatchEvent(new Event(CONSENT_GRANTED_EVENT));
      message = { type: "success", text: t("settings.dataManagement.settingsSaved") };
      setMessage(message);
    } catch (error) {
      message = { type: "error", text: t("settings.dataManagement.settingsSaveFailed") };
      setMessage(message);
    } finally {
      setConfirmingConsent(false);
      if (message) scheduleMessageClear(setMessage, message, 3000);
    }
  };

  return {
    ...pause,
    settings,
    isSaving,
    consentLoaded,
    consentLoadError,
    handleToggle,
    hasConsent,
    confirmingConsent,
    handleConfirmConsent,
    retryConsentLoad,
  };
}
