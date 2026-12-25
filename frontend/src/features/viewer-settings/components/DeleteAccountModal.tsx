"use client";

import { useId, useRef } from "react";
import { useTranslations } from "next-intl";
import { DialogPanel } from "@/components/ui/DialogPanel";

interface DeleteAccountModalProps {
  showDeleteModal: boolean;
  deletionActionInFlight: boolean;
  onClose: () => void;
  onConfirmDelete: () => void;
}

export function DeleteAccountModal({
  showDeleteModal,
  deletionActionInFlight,
  onClose,
  onConfirmDelete,
}: DeleteAccountModalProps) {
  const t = useTranslations();
  const warningId = useId();
  // 破壞性確認：初始焦點鎖取消鈕，Enter/Space 只會取消、絕不誤觸刪除。
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const setShowDeleteModal = (_show: boolean) => onClose();
  const handleDeleteAccount = onConfirmDelete;
  return (
    <>
      {/* Delete Confirmation Modal（改走 settings.deleteModal.* 翻譯） */}
      {showDeleteModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <DialogPanel
            role="alertdialog"
            ariaLabel={t("settings.deleteModal.title")}
            ariaDescribedBy={warningId}
            onClose={() => setShowDeleteModal(false)}
            initialFocusRef={cancelButtonRef}
            className="bg-gray-800 rounded-lg p-6 max-w-md w-full space-y-4 border border-white/10"
          >
            <h3 className="text-xl font-bold text-red-400">⚠️ {t("settings.deleteModal.title")}</h3>
            <div id={warningId} className="space-y-2 text-gray-300">
              <p>{t("settings.deleteModal.warning")}</p>
              <ul className="list-disc list-inside text-sm space-y-1">
                <li>{t("settings.deleteModal.point1")}</li>
                <li>{t("settings.deleteModal.point2")}</li>
                <li>{t("settings.deleteModal.point3")}</li>
              </ul>
            </div>
            <div className="flex gap-3 pt-4">
              <button
                ref={cancelButtonRef}
                onClick={() => setShowDeleteModal(false)}
                className="flex-1 px-4 py-2 bg-gray-600 hover:bg-gray-700 rounded-lg transition-colors text-white"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={deletionActionInFlight}
                className="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg transition-colors text-white"
              >
                {t("settings.deleteModal.confirmButton")}
              </button>
            </div>
          </DialogPanel>
        </div>
      )}
    </>
  );
}
