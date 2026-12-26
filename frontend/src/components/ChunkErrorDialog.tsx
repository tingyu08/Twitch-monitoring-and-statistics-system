"use client";

// 懶載入 dialog chunk 失敗時的錯誤對話框：overlay + DialogPanel
// （Esc/焦點鎖定/焦點歸還）+ ChunkErrorCard，可關閉、可點背景
// 關閉，不把使用者困在錯誤卡。呼叫端 fallback 必須綁開啟狀態
// （open ? <ChunkErrorDialog/> : null）：boundary 不卸載時，關閉後
// 若 fallback 無條件渲染，遮罩會永遠蓋住整頁。
import { useRef } from "react";
import { useTranslations } from "next-intl";
import { X } from "lucide-react";

import { DialogPanel } from "@/components/ui/DialogPanel";
import { ChunkErrorCard } from "@/components/ChunkErrorCard";

export function ChunkErrorDialog({ title, onClose }: { title: string; onClose: () => void }) {
  const t = useTranslations();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <DialogPanel
        ariaLabel={title}
        onClose={onClose}
        initialFocusRef={closeButtonRef}
        className="relative w-full max-w-lg bg-white dark:bg-[#1a1b26] rounded-2xl shadow-2xl p-6 border border-gray-200 dark:border-gray-800 animate-in zoom-in-95 duration-200"
      >
        <button
          ref={closeButtonRef}
          aria-label={t("common.close")}
          onClick={onClose}
          className="absolute right-4 top-4 p-2 rounded-full hover:bg-gray-100 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-5 h-5 text-gray-500" />
        </button>
        <ChunkErrorCard title={title} className="py-6" announce={false} />
      </DialogPanel>
    </div>
  );
}
