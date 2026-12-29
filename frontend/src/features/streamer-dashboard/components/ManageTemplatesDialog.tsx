"use client";

import { useTranslations } from "next-intl";
import { FolderOpen, Loader2, Trash2, X } from "lucide-react";
import { DialogPanel } from "@/components/ui/DialogPanel";
import type { StreamTemplate } from "@/lib/api/streamer";

type Template = StreamTemplate;

interface ManageTemplatesDialogProps {
  showManageTemplatesDialog: boolean;
  templates: Template[];
  loadingTemplates: boolean;
  templatesLoadFailed: boolean;
  templateActionLoading: boolean;
  onClose: () => void;
  onRetry: () => void;
  onLoadTemplate: (template: Template) => void;
  onDeleteTemplate: (id: string) => void;
}

/** 管理模板對話框（自 StreamSettingsEditor 拆出，畫面不變）。 */
export function ManageTemplatesDialog({
  showManageTemplatesDialog,
  templates,
  loadingTemplates,
  templatesLoadFailed,
  templateActionLoading,
  onClose,
  onRetry,
  onLoadTemplate,
  onDeleteTemplate,
}: ManageTemplatesDialogProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tCommon = useTranslations("common");
  const setShowManageTemplatesDialog = (_show: boolean) => onClose();
  const fetchTemplates = onRetry;
  const loadTemplate = onLoadTemplate;
  const handleDeleteTemplate = onDeleteTemplate;
  return (
    <>
      {/* Manage Templates Dialog */}
      {showManageTemplatesDialog && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <DialogPanel
            ariaLabel={t("manageTemplates")}
            onClose={onClose}
            className="bg-gray-900 rounded-xl w-full max-w-md p-6 shadow-2xl border border-gray-700 max-h-[80vh] flex flex-col"
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-white">{t("manageTemplates")}</h3>
              <button
                onClick={() => setShowManageTemplatesDialog(false)}
                aria-label={tCommon("close")}
                className="text-gray-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-2 min-h-[200px]">
              {loadingTemplates ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-purple-400" />
                </div>
              ) : templatesLoadFailed && templates.length === 0 ? (
                // key 讓錯誤區與 spinner div 真重掛（同位置同型別
                // 會沿用節點，role 與插入不同 task 播報不可靠）；此
                // alert 是對話框開著時唯一播報（toast 已抑制，見
                // useStreamTemplates）。
                <div key="templates-error" className="text-center py-8" role="alert">
                  <p className="text-red-400 mb-4">{t("templateLoadError")}</p>
                  <button
                    onClick={() => void fetchTemplates()}
                    className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm transition-colors"
                  >
                    {tCommon("retry")}
                  </button>
                </div>
              ) : templates.length === 0 ? (
                <p className="text-center text-gray-400 py-8">{t("noTemplates")}</p>
              ) : (
                templates.map((tpl) => (
                  <div
                    key={tpl.id}
                    className="flex items-center justify-between p-3 bg-gray-800 rounded-lg"
                  >
                    <div className="overflow-hidden">
                      <p className="font-medium text-white truncate">{tpl.templateName}</p>
                      <p className="text-xs text-gray-400 truncate">{tpl.title ?? "—"}</p>
                    </div>
                    {/* 按鈕必須常駐可見：觸控裝置沒有 hover，靠 hover 才顯示
                        會完全看不到，而刪除模板只有這一個入口。 */}
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => loadTemplate(tpl)}
                        className="p-1.5 text-gray-400 hover:text-purple-400"
                        title={t("loadTemplate")}
                        aria-label={`${t("loadTemplate")} ${tpl.templateName}`}
                      >
                        <FolderOpen className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDeleteTemplate(tpl.id)}
                        disabled={templateActionLoading}
                        className="p-1.5 text-gray-400 hover:text-red-400"
                        title={t("deleteTemplate")}
                        aria-label={`${t("deleteTemplate")} ${tpl.templateName}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </DialogPanel>
        </div>
      )}
    </>
  );
}
