"use client";

import { useId, type ReactNode } from "react";

interface PrivacyToggleRowProps {
  label: string;
  description: string;
  checked: boolean;
  /** 未載入／尚未生效：維持原生 disabled，不進 tab 序。 */
  disabled: boolean;
  /**
   * ADB：儲存中（暫時狀態）改 aria-disabled+guard，比照 ACP 匯出鈕——
   * 原生 disabled 會讓被聚焦的開關掉焦點到 body 且無還原；aria-disabled
   * 保留焦點與 tab 位置，onClick guard 擋重複送出（hook ref 為第二層）。
   */
  busy?: boolean;
  onToggle: () => void;
  /** 說明文字下方的提示（載入錯誤／尚未生效／Impact 警告）。 */
  children?: ReactNode;
}

/** 隱私開關列（VX：pause 與各 category 共用，class 與拆分前相同）。 */
export function PrivacyToggleRow({
  label,
  description,
  checked,
  disabled,
  busy = false,
  onToggle,
  children,
}: PrivacyToggleRowProps) {
  // ADB：說明與提示（Impact 警告等）程式化關聯到 switch，
  // 聚焦時 SR 會一併播報，不必靠 browse mode 逐行找。
  const descriptionId = useId();
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between p-3 bg-white dark:bg-black/20 rounded-lg border border-purple-100 dark:border-white/5 shadow-sm gap-3">
      <div className="flex-1 min-w-0">
        <div className="font-medium theme-text-primary">{label}</div>
        <div id={descriptionId}>
          <div className="theme-text-secondary text-sm">{description}</div>
          {children}
        </div>
      </div>

      <button
        onClick={() => {
          if (busy || disabled) return;
          onToggle();
        }}
        // ADB：長按 Enter 的 repeat 在儲存完成後會再觸發 click，
        // 開關反覆翻轉；擋 repeat keydown（Space 只在 keyup 觸發一次）。
        onKeyDown={(e) => {
          if (e.repeat && e.key === "Enter") e.preventDefault();
        }}
        disabled={disabled}
        aria-disabled={(busy && !disabled) || undefined}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        aria-describedby={descriptionId}
        className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 self-end sm:self-center ${
          checked ? "bg-purple-600" : "bg-gray-400 dark:bg-gray-600"
        } ${disabled || busy ? "opacity-50" : ""} ${busy && !disabled ? "cursor-not-allowed" : ""}`}
      >
        <span
          className={`absolute top-1 w-4 h-4 bg-white rounded-full transition-transform ${
            checked ? "left-7" : "left-1"
          }`}
        />
      </button>
    </div>
  );
}
