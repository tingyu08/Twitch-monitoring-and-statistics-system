"use client";

// AAG 新增、AAN 搬至 components/ui 並套用至全部對話框的
// 共用 dialog panel。語意（role/aria-modal/aria-label）之外補齊鍵盤行為：
// 開啟時焦點進 panel（或 initialFocusRef）、關閉時焦點回到開啟者
// （巢狀關閉後外層 Esc 才收得到事件）、Esc 關閉（輸入法組字中與
// 長按 repeat 不關，避免丟草稿/連關兩層）、Tab 在 panel 內循環
// （aria-modal 承諾背景不可達，trap 讓承諾成立）。
// 聚焦元素被 disabled（刪除送出中）或移除（Hourly 重試後 loading
// 分支取代重試鈕）時焦點掉 body，原本 Esc/Tab 進不了 panel。補焦點守衛：
// 模組層 stack 只有最上層 panel 動作（巢狀 sibling dialog 不互搶/同關），
// document capture keydown 在焦點不在 panel 內（或停在已 disabled 元素）
// 時接 Esc/Tab（capture 保證看到事件前的焦點/stack，不受 React root
// 在 document 上、stopPropagation 擋不住同節點 listener 的影響），
// render 後焦點在 body 或已 disabled 元素時拉回 panel 本身——不拉到
// 可操作按鈕，避免長按 Enter 的 repeat 誤觸取消/X/第一顆按鈕。
import { useEffect, useRef, type ReactNode, type RefObject } from "react";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

// 已掛載 panel 的堆疊，尾端為最上層。巢狀 dialog（StreamSettingsEditor
// 與 Save/Manage 模板 dialog 是 sibling）只有最上層的守衛能動作。
const panelStack: HTMLElement[] = [];

function isTopPanel(panel: HTMLElement): boolean {
  return panelStack[panelStack.length - 1] === panel;
}

// 焦點是否已不在 panel 的可用範圍：掉到 body/背景，或停在被 disabled
// 的元素上（瀏覽器移走 disabled 元素焦點的時機不一，兩種都要接）。
function focusOutsidePanel(panel: HTMLElement): boolean {
  const active = document.activeElement;
  if (!active || !panel.contains(active)) return true;
  return active instanceof HTMLElement && active.matches(":disabled");
}

interface DialogPanelProps {
  ariaLabel: string;
  onClose: () => void;
  className?: string;
  // 破壞性確認（刪除帳號）用 alertdialog，語意不降級為一般 dialog。
  role?: "dialog" | "alertdialog";
  ariaDescribedBy?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

export function DialogPanel({
  ariaLabel,
  onClose,
  className,
  role = "dialog",
  ariaDescribedBy,
  initialFocusRef,
  children,
}: DialogPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // document listener 只註冊一次，onClose 走 ref 避免抓到舊 closure。
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const opener = document.activeElement as HTMLElement | null;
    panelStack.push(panel);
    (initialFocusRef?.current ?? panel).focus();
    return () => {
      // 依元素移除（整棵卸載時外層 cleanup 先跑，不能用 pop）。
      const index = panelStack.indexOf(panel);
      if (index !== -1) panelStack.splice(index, 1);
      // 開啟者已被卸載（例如清單重繪）時不硬搶焦點，維持現狀。
      if (opener && document.contains(opener)) opener.focus();
    };
    // 只在掛載時進出焦點；initialFocusRef 是穩定 ref。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // AAS 焦點守衛一：焦點不在 panel 內時，Esc/Tab 由 document capture 接。
  // 焦點在 panel 內時不動作，交給下方 React onKeyDown（內層 stopPropagation
  // 的 Esc 如遊戲搜尋收結果，行為不變）。
  useEffect(() => {
    const handleDocumentKeyDown = (e: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel || e.defaultPrevented || !isTopPanel(panel)) return;
      if (!focusOutsidePanel(panel)) return;
      if (e.key === "Escape") {
        if (e.isComposing || e.repeat) return;
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      e.preventDefault();
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const target = e.shiftKey ? focusable[focusable.length - 1] : focusable[0];
      (target ?? panel).focus({ preventScroll: true });
    };
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown, true);
  }, []);

  // AAS 焦點守衛二：disabled/移除都伴隨 rerender，render 後焦點若掉到
  // body 或停在已 disabled 元素，拉回 panel 本身（不拉到按鈕防 repeat
  // 誤觸）。只認 body/disabled，不搶背景其他元素的焦點；非最上層不動作。
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || !isTopPanel(panel)) return;
    const active = document.activeElement;
    const dropped =
      active === document.body ||
      (active !== null &&
        panel.contains(active) &&
        active instanceof HTMLElement &&
        active.matches(":disabled"));
    if (dropped) panel.focus({ preventScroll: true });
  });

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
    if (!first || !last) return;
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
      role={role}
      aria-modal="true"
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className={`outline-none ${className ?? ""}`}
    >
      {children}
    </div>
  );
}
