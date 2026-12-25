"use client";

import { useTranslations } from "next-intl";
import type { DeletionStatus } from "../types";

interface PendingDeletionBannerProps {
  deletionStatus: DeletionStatus | null;
  deletionActionInFlight: boolean;
  onCancelDeletion: () => void;
}

export function PendingDeletionBanner({
  deletionStatus,
  deletionActionInFlight,
  onCancelDeletion,
}: PendingDeletionBannerProps) {
  const t = useTranslations();
  const handleCancelDeletion = onCancelDeletion;
  return (
    <>
      {/* 刪除待處理提示（改走 settings.pendingDeletion.* 翻譯） */}
      {deletionStatus?.hasPendingDeletion && (
        <div className="p-4 bg-yellow-900/50 border border-yellow-500 rounded-lg">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-yellow-200">
                ⚠️ {t("settings.pendingDeletion.title")}
              </h3>
              <p className="text-yellow-200/80 text-sm mt-1">
                {t("settings.pendingDeletion.message", {
                  days: deletionStatus.remainingDays ?? "-",
                })}
              </p>
            </div>
            <button
              onClick={handleCancelDeletion}
              disabled={deletionActionInFlight}
              className="px-4 py-2 bg-yellow-600 hover:bg-yellow-700 disabled:opacity-50 rounded-lg text-white transition-colors"
            >
              {t("settings.pendingDeletion.cancelButton")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
