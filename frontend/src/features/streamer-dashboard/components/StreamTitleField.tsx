"use client";

// 第 6 輪審查 AAG：自 StreamSettingsEditor 抽出（函式行數上限騰
// 空間給 dialog 語意），畫面不變；label 以 useId 與 input 關聯，
// 不再只有 placeholder 當名稱。
// ACX 對比：對話框寫死 gray-900、輸入框 gray-800，gray-500 hint/
// placeholder 僅 3.67/3.04，設定子元件一律 gray-400（6.82/5.64）。
import { useId } from "react";
import { useTranslations } from "next-intl";

interface StreamTitleFieldProps {
  title: string;
  isTitleBlank: boolean;
  onTitleChange: (value: string) => void;
}

export function StreamTitleField({ title, isTitleBlank, onTitleChange }: StreamTitleFieldProps) {
  const t = useTranslations("streamer.settingsEditor");
  const inputId = useId();
  return (
    <div>
      <label htmlFor={inputId} className="block text-sm font-medium text-gray-300 mb-2">
        {t("streamTitle")}
      </label>
      <input
        id={inputId}
        type="text"
        value={title}
        onChange={(e) => onTitleChange(e.target.value)}
        maxLength={140}
        placeholder={t("streamTitlePlaceholder")}
        className="w-full px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                   text-white placeholder-gray-400 focus:border-purple-500 focus:ring-1
                   focus:ring-purple-500 transition-colors"
      />
      <p className="mt-1 text-xs text-gray-400">
        {title.length}/140 {t("streamTitleHint")}
      </p>
      {/* 空白標題無法儲存/建模板，說明原因 */}
      {isTitleBlank && (
        <p role="alert" className="mt-1 text-xs text-red-400">
          {t("titleRequired")}
        </p>
      )}
    </div>
  );
}
