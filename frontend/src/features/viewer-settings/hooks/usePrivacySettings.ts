"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation } from "@tanstack/react-query";
import { viewerApi } from "@/lib/api/viewer";
import { updateConsentSetting, type ConsentCollectKey } from "@/lib/api/privacy";
import { scheduleMessageClear } from "../settingsMessage";
import type { PrivacySettings, SetSettingsMessage, SettingsMessage } from "../types";
import type { PrivacyDataSource } from "./usePrivacyData";

/**
 * 同意設定與暫停收集開關（VX 自 page.tsx 拆出）。
 * 狀態由 usePrivacyData 的單一 query 結果同步，同步語意與拆分前相同：
 * 只有拿到 settings 物件才算載入成功，未載入成功時停用對應操作。
 */
export function usePrivacySettings(source: PrivacyDataSource, setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const [settings, setSettings] = useState<PrivacySettings>({});
  const [isSaving, setIsSaving] = useState(false);
  // pauseCollection 是目前唯一全面生效的開關（所有寫入路徑
  // 都有強制執行），但之前設定頁沒有 UI；補上。
  const [pauseCollection, setPauseCollection] = useState(false);
  const [pauseSaving, setPauseSaving] = useState(false);
  // 以前 privacy settings 讀取失敗都靜默吞掉，開關顯示預設值
  // （未暫停），使用者會依錯誤狀態操作。改成記錄是否載入成功：
  // 未成功（載入中或失敗）時停用對應操作，失敗時顯示錯誤。
  const [pauseLoaded, setPauseLoaded] = useState(false);
  const [pauseLoadError, setPauseLoadError] = useState(false);
  // pref/status 讀取失敗或載入中時 settings 是 {}，各開關顯示
  // 「關閉」且可點，但實際預設是全開，會誤導使用者。pauseCollection：
  // 未載入成功時停用開關、不顯示 Impact 警告，失敗時顯示錯誤。
  const [consentLoaded, setConsentLoaded] = useState(false);
  // ADB：儲存中防重入第二層（第一層是開關 aria-disabled+guard）。
  // state guard 擋不住同 tick 程式化連點，ref 同步上鎖；放開與
  // setIsSaving(false) 同步、中間不插 await，避免舊 closure 重入。
  const consentSavingRef = useRef(false);
  const pauseSavingRef = useRef(false);
  const [consentLoadError, setConsentLoadError] = useState(false);

  const privacyData = source.data;
  const privacyDataUpdatedAt = source.dataUpdatedAt;
  useEffect(() => {
    if (!privacyData) return;
    const { consentData, privacySettings } = privacyData;
    // 只有拿到 settings 物件才算載入成功。
    if (consentData && consentData.settings && typeof consentData.settings === "object") {
      setSettings(consentData.settings);
      setConsentLoaded(true);
      setConsentLoadError(false);
    } else {
      setConsentLoadError(true);
    }
    // getPrivacySettings 失敗回 null（不 throw），要明確判斷。
    if (privacySettings && typeof privacySettings.pauseCollection === "boolean") {
      setPauseCollection(privacySettings.pauseCollection);
      setPauseLoaded(true);
      setPauseLoadError(false);
    } else {
      setPauseLoadError(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  // 整批載入拋錯：consent 與 pause 都視為未載入。
  const privacyErrorUpdatedAt = source.errorUpdatedAt;
  useEffect(() => {
    if (!source.isError) return;
    setPauseLoadError(true);
    setConsentLoadError(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  // 切換改 useMutation（retry 預設 0，不自動重送 POST/PATCH）。
  const toggleConsentMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: boolean }) =>
      updateConsentSetting(key, value),
  });
  const pauseCollectionMutation = useMutation({
    mutationFn: (value: boolean) => viewerApi.updatePrivacySettings(value),
  });

  // 切換設定
  const handleToggle = async (key: ConsentCollectKey) => {
    // 狀態未載入成功時不可切換（不知道目前值）。
    if (!consentLoaded) return;
    if (consentSavingRef.current) return;
    consentSavingRef.current = true;
    const newValue = !settings[key];
    const newSettings = { ...settings, [key]: newValue };
    setSettings(newSettings);

    setIsSaving(true);
    let message: SettingsMessage | null = null;
    try {
      await toggleConsentMutation.mutateAsync({ key, value: newValue });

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

  // 切換暫停收集（1：唯一全面生效的開關）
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
    settings,
    isSaving,
    consentLoaded,
    consentLoadError,
    handleToggle,
    pauseCollection,
    pauseSaving,
    pauseLoaded,
    pauseLoadError,
    handlePauseToggle,
  };
}
