"use client";

import type { ReactNode } from "react";

interface PrivacyToggleRowProps {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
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
  onToggle,
  children,
}: PrivacyToggleRowProps) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between p-3 bg-white dark:bg-black/20 rounded-lg border border-purple-100 dark:border-white/5 shadow-sm gap-3">
      <div className="flex-1 min-w-0">
        <div className="font-medium theme-text-primary">{label}</div>
        <div className="theme-text-secondary text-sm">{description}</div>
        {children}
      </div>

      <button
        onClick={onToggle}
        disabled={disabled}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 self-end sm:self-center ${
          checked ? "bg-purple-600" : "bg-gray-400 dark:bg-gray-600"
        } ${disabled ? "opacity-50" : ""}`}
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
