"use client";

// 第 6 輪審查 AAG：StreamSettingsEditor 與兩個模板對話框共用的
// dialog panel。語意（role/aria-modal/aria-label）之外補齊鍵盤行為：
// 開啟時焦點進 panel（或 initialFocusRef）、關閉時焦點回到開啟者
// （巢狀關閉後外層 Esc 才收得到事件）、Esc 關閉（輸入法組字中與
// 長按 repeat 不關，避免丟草稿/連關兩層）、Tab 在 panel 內循環
// （aria-modal 承諾背景不可達，trap 讓承諾成立）。
import { useEffect, useRef, type ReactNode, type RefObject } from "react";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

interface DialogPanelProps {
  ariaLabel: string;
  onClose: () => void;
  className?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

export function DialogPanel({
  ariaLabel,
  onClose,
  className,
  initialFocusRef,
  children,
}: DialogPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    (initialFocusRef?.current ?? panelRef.current)?.focus();
    return () => {
      // 開啟者已被卸載（例如清單重繪）時不硬搶焦點，維持現狀。
      if (opener && document.contains(opener)) opener.focus();
    };
    // 只在掛載時進出焦點；initialFocusRef 是穩定 ref。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      if (e.nativeEvent.isComposing || e.repeat) return;
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !panelRef.current) return;
    const focusable = Array.from(
      panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
    );
    if (focusable.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className={`outline-none ${className ?? ""}`}
    >
      {children}
    </div>
  );
}
