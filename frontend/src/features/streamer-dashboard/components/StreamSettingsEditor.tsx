"use client";

// 表單/模板/遊戲搜尋狀態機拆至 hooks、
// 欄位與對話框拆至子元件，本體只組裝，行為與畫面不變。
// hook 呼叫順序：form（settings）→ templates → gameSearch，與拆分前
// 的抓取順序相同。
// Header/TemplateLoader/Footer 拆為同檔
// 未匯出子元件（模組層定義，避免重掛載掉焦點），主函式降回行數
// 基準內；state/hooks 全留主函式，DialogPanel 焦點行為不變。
import { useTranslations } from "next-intl";
import { X, Save, Loader2, AlertCircle, FolderOpen, Plus } from "lucide-react";
import { DialogPanel } from "@/components/ui/DialogPanel";
import { startLoginRedirect } from "@/lib/api/auth";
import type { StreamTemplate } from "@/lib/api/streamer";
import { useStreamSettingsForm } from "../hooks/useStreamSettingsForm";
import { useStreamTemplates } from "../hooks/useStreamTemplates";
import { useGameSearch } from "../hooks/useGameSearch";
import { GameCategoryField } from "./GameCategoryField";
import { TagsField } from "./TagsField";
import { SaveTemplateDialog } from "./SaveTemplateDialog";
import { StreamTitleField } from "./StreamTitleField";
import { ManageTemplatesDialog } from "./ManageTemplatesDialog";
import { claimAlertSlot } from "@/lib/alertSlot";

interface StreamSettingsEditorProps {
  isOpen: boolean;
  onClose: () => void;
}

export function StreamSettingsEditor({ isOpen, onClose }: StreamSettingsEditorProps) {
  const t = useTranslations("streamer.settingsEditor");

  const form = useStreamSettingsForm({ isOpen, onClose });
  const {
    title,
    setTitle,
    selectedGame,
    tags,
    tagInput,
    setTagInput,
    gameQuery,
    setGameQuery,
    settings,
    loading,
    error,
    reauthRequired,
    isTitleBlank,
    isSaveBlockedByTitle,
    isGameUnselected,
    isTagPending,
    saving,
  } = form;
  const templatesState = useStreamTemplates({
    isOpen,
    draft: { title, selectedGame, tags },
    applyTemplate: form.applyTemplate,
  });
  const { templates, setShowSaveTemplateDialog, setShowManageTemplatesDialog, loadTemplate } =
    templatesState;
  const { gameResults, searchingGames, gameSearchFailed } = useGameSearch(gameQuery, isOpen);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <DialogPanel
        ariaLabel={t("title")}
        onClose={onClose}
        className="bg-gray-900 rounded-2xl w-full max-w-2xl mx-4 max-h-[90vh] overflow-hidden shadow-2xl border border-gray-700"
      >
        <StreamSettingsHeader
          loading={loading}
          onManageTemplates={() => setShowManageTemplatesDialog(true)}
          onClose={onClose}
        />

        {/* Content */}
        <div className="p-6 overflow-y-auto max-h-[calc(90vh-180px)]">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
            </div>
          ) : error ? (
            // 設定載入錯誤原無 role 也無 toast，與模板失敗同波
            // 時主要錯誤無聲。走 alert 槽位播報，key 防與 spinner
            // div 沿用節點。
            <div
              key="settings-error"
              ref={claimAlertSlot}
              className="flex flex-col items-center justify-center gap-4 py-12 text-red-400"
            >
              <AlertCircle className="w-12 h-12" />
              <p>{error}</p>
              {reauthRequired && <ReauthorizeButton />}
            </div>
          ) : (
            <div className="space-y-6">
              {/* Template Loader */}
              {templates.length > 0 && (
                <TemplateLoaderField templates={templates} onLoadTemplate={loadTemplate} />
              )}

              <StreamTitleField
                title={title}
                isTitleBlank={isTitleBlank}
                onTitleChange={setTitle}
              />

              <GameCategoryField
                selectedGame={selectedGame}
                gameQuery={gameQuery}
                gameResults={gameResults}
                searchingGames={searchingGames}
                gameSearchFailed={gameSearchFailed}
                isGameUnselected={isGameUnselected}
                onGameQueryChange={setGameQuery}
                onSelectGame={form.selectGame}
                onClearSelectedGame={form.clearSelectedGame}
                onCancelSearch={form.cancelGameSearch}
              />

              <TagsField
                tags={tags}
                tagInput={tagInput}
                isTagPending={isTagPending}
                onTagInputChange={setTagInput}
                onTagKeyDown={form.handleTagKeyDown}
                onRemoveTag={form.removeTag}
              />

              {/* 儲存失敗已由 toast 播報，這裡不帶 role 以免重複；sticky
                  讓表單捲動時仍看得到 */}
              {reauthRequired && (
                <div className="sticky bottom-0 flex items-center justify-between gap-3 rounded-lg border border-amber-600 bg-amber-950 p-3 text-sm text-amber-200">
                  <p>{t("reauthRequired")}</p>
                  <ReauthorizeButton />
                </div>
              )}
            </div>
          )}
        </div>

        <StreamSettingsFooter
          loading={loading}
          isTitleBlank={isTitleBlank}
          isSaveBlockedByTitle={isSaveBlockedByTitle}
          isGameUnselected={isGameUnselected}
          isTagPending={isTagPending}
          error={error}
          settings={settings}
          saving={saving}
          onSaveAsTemplate={() => setShowSaveTemplateDialog(true)}
          onClose={onClose}
          onSave={form.handleSave}
        />
      </DialogPanel>

      <SaveTemplateDialog
        showSaveTemplateDialog={templatesState.showSaveTemplateDialog}
        newTemplateName={templatesState.newTemplateName}
        isTitleBlank={isTitleBlank}
        isGameUnselected={isGameUnselected}
        isTagPending={isTagPending}
        templateActionLoading={templatesState.templateActionLoading}
        onNewTemplateNameChange={templatesState.setNewTemplateName}
        onClose={() => setShowSaveTemplateDialog(false)}
        onCreateTemplate={templatesState.handleCreateTemplate}
      />

      <ManageTemplatesDialog
        showManageTemplatesDialog={templatesState.showManageTemplatesDialog}
        templates={templates}
        loadingTemplates={templatesState.loadingTemplates}
        templatesLoadFailed={templatesState.templatesLoadFailed}
        templateActionLoading={templatesState.templateActionLoading}
        onClose={() => setShowManageTemplatesDialog(false)}
        onRetry={() => void templatesState.fetchTemplates()}
        onLoadTemplate={loadTemplate}
        onDeleteTemplate={templatesState.handleDeleteTemplate}
      />
    </div>
  );
}

function ReauthorizeButton() {
  const t = useTranslations("streamer");

  return (
    <button
      type="button"
      onClick={() => void startLoginRedirect("streamer")}
      className="shrink-0 px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm font-medium transition-colors"
    >
      {t("reauthorizeButton")}
    </button>
  );
}

interface StreamSettingsHeaderProps {
  loading: boolean;
  onManageTemplates: () => void;
  onClose: () => void;
}

function StreamSettingsHeader({ loading, onManageTemplates, onClose }: StreamSettingsHeaderProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tCommon = useTranslations("common");

  return (
    <div className="flex items-center justify-between p-6 border-b border-gray-700">
      <div className="flex items-center gap-3">
        <h2 className="text-xl font-semibold text-white">{t("title")}</h2>
        <div className="flex items-center gap-2">
          <button
            onClick={onManageTemplates}
            disabled={loading}
            className="p-1.5 text-gray-400 hover:text-purple-400 hover:bg-purple-500/10 rounded-lg transition-colors disabled:opacity-40 disabled:pointer-events-none"
            title={t("manageTemplates")}
          >
            <FolderOpen className="w-4 h-4" />
          </button>
        </div>
      </div>
      <button
        onClick={onClose}
        aria-label={tCommon("close")}
        className="p-2 rounded-lg hover:bg-gray-800 transition-colors"
      >
        <X className="w-5 h-5 text-gray-400" />
      </button>
    </div>
  );
}

interface TemplateLoaderFieldProps {
  templates: StreamTemplate[];
  onLoadTemplate: (template: StreamTemplate) => void;
}

function TemplateLoaderField({ templates, onLoadTemplate }: TemplateLoaderFieldProps) {
  const t = useTranslations("streamer.settingsEditor");

  return (
    <div className="flex items-center gap-3 p-3 bg-purple-500/10 border border-purple-500/20 rounded-lg">
      <FolderOpen className="w-4 h-4 text-purple-400" />
      <select
        aria-label={t("loadTemplate")}
        className="bg-transparent text-sm text-purple-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-purple-400 rounded w-full cursor-pointer"
        onChange={(e) => {
          const template = templates.find((tpl) => tpl.id === e.target.value);
          if (template) onLoadTemplate(template);
          e.target.value = ""; // Reset selection
        }}
        defaultValue=""
      >
        <option value="" disabled className="bg-gray-800">
          {t("loadTemplate")}
        </option>
        {templates.map((tpl) => (
          <option key={tpl.id} value={tpl.id} className="bg-gray-800">
            {tpl.templateName}
          </option>
        ))}
      </select>
    </div>
  );
}

type StreamSettingsFooterProps = Pick<
  ReturnType<typeof useStreamSettingsForm>,
  | "loading"
  | "isTitleBlank"
  | "isSaveBlockedByTitle"
  | "isGameUnselected"
  | "isTagPending"
  | "error"
  | "settings"
  | "saving"
> & {
  onSaveAsTemplate: () => void;
  onClose: () => void;
  onSave: () => void;
};

function StreamSettingsFooter({
  loading,
  isTitleBlank,
  isSaveBlockedByTitle,
  isGameUnselected,
  isTagPending,
  error,
  settings,
  saving,
  onSaveAsTemplate,
  onClose,
  onSave,
}: StreamSettingsFooterProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tCommon = useTranslations("common");

  return (
    <div className="flex items-center justify-between p-6 border-t border-gray-700 bg-gray-800/50">
      <button
        onClick={onSaveAsTemplate}
        disabled={loading || isTitleBlank}
        title={isTitleBlank ? t("titleRequired") : undefined}
        className="text-sm text-purple-400 hover:text-purple-300 transition-colors flex items-center gap-1.5
                       disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Plus className="w-4 h-4" />
        {t("saveAsTemplate")}
      </button>

      <div className="flex items-center gap-3">
        <button
          onClick={onClose}
          className="px-4 py-2 text-gray-300 hover:text-white transition-colors"
        >
          {tCommon("cancel")}
        </button>
        <button
          onClick={onSave}
          disabled={
            saving ||
            loading ||
            isSaveBlockedByTitle ||
            isGameUnselected ||
            isTagPending ||
            !!error ||
            !settings
          }
          title={isSaveBlockedByTitle ? t("titleRequired") : undefined}
          className="flex items-center gap-2 px-6 py-2 bg-purple-600 hover:bg-purple-700
                       text-white rounded-lg font-medium transition-colors disabled:opacity-50
                       disabled:cursor-not-allowed"
        >
          {saving ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              {t("saving")}
            </>
          ) : (
            <>
              <Save className="w-4 h-4" />
              {tCommon("save")}
            </>
          )}
        </button>
      </div>
    </div>
  );
}
