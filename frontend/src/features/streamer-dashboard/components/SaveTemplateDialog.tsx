"use client";

import { useRef } from "react";
import { useTranslations } from "next-intl";
import { DialogPanel } from "@/components/ui/DialogPanel";

interface SaveTemplateDialogProps {
  showSaveTemplateDialog: boolean;
  newTemplateName: string;
  isTitleBlank: boolean;
  isGameUnselected: boolean;
  isTagPending: boolean;
  templateActionLoading: boolean;
  onNewTemplateNameChange: (value: string) => void;
  onClose: () => void;
  onCreateTemplate: () => void;
}

/** 儲存模板對話框（VX 自 StreamSettingsEditor 拆出，畫面不變）。 */
export function SaveTemplateDialog({
  showSaveTemplateDialog,
  newTemplateName,
  isTitleBlank,
  isGameUnselected,
  isTagPending,
  templateActionLoading,
  onNewTemplateNameChange,
  onClose,
  onCreateTemplate,
}: SaveTemplateDialogProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tCommon = useTranslations("common");
  const setNewTemplateName = onNewTemplateNameChange;
  const setShowSaveTemplateDialog = (_show: boolean) => onClose();
  const handleCreateTemplate = onCreateTemplate;
  const nameInputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      {/* Save Template Dialog */}
      {showSaveTemplateDialog && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <DialogPanel
            ariaLabel={t("saveAsTemplate")}
            onClose={onClose}
            initialFocusRef={nameInputRef}
            className="bg-gray-900 rounded-xl w-full max-w-sm p-6 shadow-2xl border border-gray-700"
          >
            <h3 className="text-lg font-semibold text-white mb-4">{t("saveAsTemplate")}</h3>
            <input
              ref={nameInputRef}
              aria-label={t("templateNamePlaceholder")}
              type="text"
              value={newTemplateName}
              onChange={(e) => setNewTemplateName(e.target.value)}
              placeholder={t("templateNamePlaceholder")}
              // 與後端 schema templateName max(80) 對齊。
              maxLength={80}
              className="w-full px-4 py-2 bg-gray-800 border border-gray-600 rounded-lg
                       text-white placeholder-gray-400 mb-4 focus:ring-1 focus:ring-purple-500"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowSaveTemplateDialog(false)}
                className="px-3 py-1.5 text-gray-400 hover:text-white"
              >
                {tCommon("cancel")}
              </button>
              <button
                onClick={handleCreateTemplate}
                disabled={
                  !newTemplateName.trim() ||
                  isTitleBlank ||
                  isGameUnselected ||
                  isTagPending ||
                  templateActionLoading
                }
                className="px-3 py-1.5 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50"
              >
                {tCommon("save")}
              </button>
            </div>
          </DialogPanel>
        </div>
      )}
    </>
  );
}
