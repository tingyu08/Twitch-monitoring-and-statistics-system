"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { DialogPanel } from "@/components/ui/DialogPanel";
import { InteractionBreakdown } from "@/lib/api/viewer";

interface InteractionDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  type: string;
  data: InteractionBreakdown;
}

interface InteractionTypeInfo {
  name: string;
  description: string;
  icon: string;
  color: string;
  getValue: (data: InteractionBreakdown) => number;
  getDetails: (data: InteractionBreakdown) => { label: string; value: string }[];
}

const getInteractionTypes = (t: (key: string) => string): Record<string, InteractionTypeInfo> => ({
  chat: {
    name: t("stats.interactionModal.chatName"),
    description: t("stats.interactionModal.chatDesc"),
    icon: "💬",
    color: "#3b82f6",
    getValue: (d) => d.chatMessages,
    getDetails: (d) => [
      {
        label: t("stats.interactionModal.msgCount"),
        value: d.chatMessages.toLocaleString(),
      },
      {
        label: t("stats.interactionModal.ratio"),
        value: `${(
          (d.chatMessages / (d.chatMessages + d.subscriptions + d.cheers + d.giftSubs + d.raids)) *
          100
        ).toFixed(1)}%`,
      },
    ],
  },
  sub: {
    name: t("stats.interactionModal.subName"),
    description: t("stats.interactionModal.subDesc"),
    icon: "⭐",
    color: "#8b5cf6",
    getValue: (d) => d.subscriptions,
    getDetails: (d) => [
      {
        label: t("stats.interactionModal.subCount"),
        value: d.subscriptions.toLocaleString(),
      },
      {
        label: t("stats.interactionModal.ratio"),
        value: `${(
          (d.subscriptions / (d.chatMessages + d.subscriptions + d.cheers + d.giftSubs + d.raids)) *
          100
        ).toFixed(1)}%`,
      },
    ],
  },
  cheer: {
    name: t("stats.interactionModal.bitsName"),
    description: t("stats.interactionModal.bitsDesc"),
    icon: "💎",
    color: "#eab308",
    getValue: (d) => d.cheers,
    getDetails: (d) => [
      {
        label: t("stats.interactionModal.cheerCount"),
        value: d.cheers.toLocaleString(),
      },
      {
        label: t("stats.interactionModal.totalBits"),
        value: (d.totalBits || 0).toLocaleString(),
      },
      {
        label: t("stats.interactionModal.estValue"),
        value: `$${((d.totalBits || 0) / 100).toFixed(2)} USD`,
      },
    ],
  },
  gift: {
    name: t("stats.interactionModal.giftName"),
    description: t("stats.interactionModal.giftDesc"),
    icon: "🎁",
    color: "#f43f5e",
    getValue: (d) => d.giftSubs,
    getDetails: (d) => [
      {
        label: t("stats.interactionModal.giftCount"),
        value: d.giftSubs.toLocaleString(),
      },
      {
        label: t("stats.interactionModal.ratio"),
        value: `${(
          (d.giftSubs / (d.chatMessages + d.subscriptions + d.cheers + d.giftSubs + d.raids)) *
          100
        ).toFixed(1)}%`,
      },
    ],
  },
  raid: {
    name: t("stats.interactionModal.raidName"),
    description: t("stats.interactionModal.raidDesc"),
    icon: "🎉",
    color: "#10b981",
    getValue: (d) => d.raids,
    getDetails: (d) => [
      {
        label: t("stats.interactionModal.raidCount"),
        value: d.raids.toLocaleString(),
      },
      {
        label: t("stats.interactionModal.ratio"),
        value: `${(
          (d.raids / (d.chatMessages + d.subscriptions + d.cheers + d.giftSubs + d.raids)) *
          100
        ).toFixed(1)}%`,
      },
    ],
  },
});

export function InteractionDetailModal({
  isOpen,
  onClose,
  type,
  data,
}: InteractionDetailModalProps) {
  const t = useTranslations();
  // 原本 X 與 footer 關閉鈕都有 autoFocus，footer 後掛載實際取得焦點；
  // 遷移 DialogPanel 後以 initialFocusRef 鎖定同一落點（AAN）。
  const footerCloseRef = useRef<HTMLButtonElement>(null);
  const interactionTypes = getInteractionTypes(t);
  const typeInfo = interactionTypes[type];

  if (!isOpen || !typeInfo) return null;

  const details = typeInfo.getDetails(data);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <DialogPanel
        ariaLabel={typeInfo.name}
        onClose={onClose}
        initialFocusRef={footerCloseRef}
        className="relative z-10 w-full max-w-md rounded-2xl bg-white dark:bg-[#1a1b26] border border-gray-200 dark:border-gray-800 shadow-2xl p-6 mx-4"
      >
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-3">
            <span
              className="text-3xl p-2 rounded-xl"
              style={{ backgroundColor: `${typeInfo.color}20` }}
            >
              {typeInfo.icon}
            </span>
            <div>
              <h2 className="text-xl font-bold">{typeInfo.name}</h2>
              <p className="text-sm text-muted-foreground">{typeInfo.description}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-muted transition-colors"
            aria-label={t("stats.interactionModal.close")}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {/* Stats */}
        <div className="space-y-4">
          {details.map((detail, index) => (
            <div key={index} className="flex items-center justify-between p-4 rounded-xl bg-muted">
              <span className="text-muted-foreground">{detail.label}</span>
              <span className="font-semibold text-lg">{detail.value}</span>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="mt-6 pt-4 border-t border-gray-200 dark:border-gray-800">
          <button
            ref={footerCloseRef}
            onClick={onClose}
            className="w-full py-3 px-4 rounded-xl bg-purple-600 text-white font-medium hover:bg-purple-700 transition-colors"
          >
            {t("stats.interactionModal.close")}
          </button>
        </div>
      </DialogPanel>
    </div>
  );
}

// Hook for managing modal state
export function useInteractionDetailModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedType, setSelectedType] = useState<string>("");

  const openModal = (type: string) => {
    setSelectedType(type);
    setIsOpen(true);
  };

  const closeModal = () => {
    setIsOpen(false);
    setSelectedType("");
  };

  return {
    isOpen,
    selectedType,
    openModal,
    closeModal,
  };
}
