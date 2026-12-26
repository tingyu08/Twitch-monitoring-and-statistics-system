"use client";

import { useId, useRef } from "react";
import { useTranslations } from "next-intl";
import { DialogPanel } from "@/components/ui/DialogPanel";
import { SettingsMessageBanner } from "./SettingsMessageBanner";
import type { SettingsMessage } from "../types";

interface DeleteAccountModalProps {
  showDeleteModal: boolean;
  deletionActionInFlight: boolean;
  onClose: () => void;
  onConfirmDelete: () => void;
  // ACU：刪除失敗訊息（scope=deleteDialog）顯示在對話框內；
  // 頁面橫幅在 aria-modal 外播不到。無訊息時常駐空 region 不佔版面。
  message?: SettingsMessage | null;
}

export function DeleteAccountModal({
  showDeleteModal,
  deletionActionInFlight,
  onClose,
  onConfirmDelete,
  message = null,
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
            className="bg-gray-800 rounded-lg p-6 max-w-md w-full border border-white/10"
          >
            <h3 className="text-xl font-bold text-red-400">⚠️ {t("settings.deleteModal.title")}</h3>
            <div id={warningId} className="space-y-2 text-gray-300 mt-4">
              <p>{t("settings.deleteModal.warning")}</p>
              <ul className="list-disc list-inside text-sm space-y-1">
                <li>{t("settings.deleteModal.point1")}</li>
                <li>{t("settings.deleteModal.point2")}</li>
                <li>{t("settings.deleteModal.point3")}</li>
              </ul>
            </div>
            <SettingsMessageBanner message={message} className="mt-4" />
            <div className="flex gap-3 pt-4 mt-4">
              <button
                ref={cancelButtonRef}
                onClick={() => setShowDeleteModal(false)}
                // ADG：擋 Enter repeat——刪除入口長按 Enter 開對話框、
                // 焦點移到本鈕，下一個 repeat 會立刻把它關掉。
                onKeyDown={(e) => {
                  if (e.repeat && e.key === "Enter") e.preventDefault();
                }}
                className="flex-1 px-4 py-2 bg-gray-600 hover:bg-gray-700 rounded-lg transition-colors text-white"
              >
                {/* ADG：送出中本鈕只關對話框、不取消已送出的刪除請求，
                    文案改「關閉」免誤解為可取消刪除（真正撤銷在頁面
                    橫幅）；同一顆 button 只換文字，不掉焦點。 */}
                {t(deletionActionInFlight ? "common.close" : "common.cancel")}
              </button>
              <button
                // ADB：送出中 aria-disabled+guard 保焦點（原生 disabled
                // 掉焦點、AAS 守衛拉回 panel；改後焦點留在確認鈕，
                // 長按 Enter repeat 擋 keydown 防完成後重複 POST）。
                // 取消/Esc 維持可用（ACU：送出中關閉、失敗走頁面橫幅）。
                aria-disabled={deletionActionInFlight || undefined}
                onClick={() => {
                  if (deletionActionInFlight) return;
                  handleDeleteAccount();
                }}
                onKeyDown={(e) => {
                  if (e.repeat && e.key === "Enter") e.preventDefault();
                }}
                className={`flex-1 px-4 py-2 bg-red-600 rounded-lg transition-colors text-white ${
                  deletionActionInFlight ? "opacity-50 cursor-not-allowed" : "hover:bg-red-700"
                }`}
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
