"use client";

import { omitUndefined } from "@/lib/omit-undefined";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { createStreamTemplate, deleteStreamTemplate, getStreamTemplates } from "@/lib/api/streamer";
import type {
  CreateStreamTemplatePayload,
  GameSearchResult,
  StreamTemplate,
} from "@/lib/api/streamer";
import type { HttpClientError } from "@/lib/api/httpClient";

type Template = StreamTemplate;

const TEMPLATES_QUERY_KEY = ["streamer", "templates"] as const;

interface UseStreamTemplatesOptions {
  isOpen: boolean;
  /** 建立模板時一併存入的目前表單值。 */
  draft: { title: string; selectedGame: GameSearchResult | null; tags: string[] };
  /** 套用模板到表單（載入中回 false）。 */
  applyTemplate: (template: Template) => boolean;
}

/**
 * 串流設定模板清單、建立/刪除與對話框狀態（自
 * StreamSettingsEditor 拆出，語意不變；取消儲存對話框不清空名稱）。
 */
export function useStreamTemplates({ isOpen, draft, applyTemplate }: UseStreamTemplatesOptions) {
  const t = useTranslations("streamer.settingsEditor");
  const queryClient = useQueryClient();
  const { title, selectedGame, tags } = draft;

  // Templates dialog state
  const [showSaveTemplateDialog, setShowSaveTemplateDialog] = useState(false);
  const [showManageTemplatesDialog, setShowManageTemplatesDialog] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState("");

  // 模板改 useQuery。staleTime 0 +
  // enabled=isOpen：每次打開都重抓（遷移前行為），retry:false 失敗
  // 直接顯示錯誤不自動重試。
  const templatesQuery = useQuery({
    queryKey: TEMPLATES_QUERY_KEY,
    queryFn: ({ signal }) => getStreamTemplates(signal),
    enabled: isOpen,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const templates = templatesQuery.data ?? [];
  const loadingTemplates = templatesQuery.isFetching;
  // 模板載入失敗不可吞掉假裝沒有模板
  const templatesLoadFailed = templatesQuery.isError;

  // 模板載入失敗要讓使用者知道並可在模板管理裡重試，不能靜默顯示
  // 「尚無儲存的模板」；每次失敗（errorUpdatedAt 變化）toast 一次。
  // 管理對話框開著且錯誤區實際可見（無快取模板）時不 toast，
  // 由對話框內 role="alert" 播報，避免同文案 toast（aria-live
  // polite、且在 aria-modal 面板外）與 alert 雙播；有快取模板時
  // 錯誤區不渲染、仍須 toast。isOpen 條件防編輯器已關（儲存成功
  // 關閉）但 showManageTemplatesDialog 殘留 true 時吞掉通知。
  const templatesErrorUpdatedAt = templatesQuery.errorUpdatedAt;
  const toastedTemplatesErrorAtRef = useRef(0);
  useEffect(() => {
    if (
      templatesQuery.isError &&
      templatesErrorUpdatedAt > 0 &&
      toastedTemplatesErrorAtRef.current !== templatesErrorUpdatedAt
    ) {
      toastedTemplatesErrorAtRef.current = templatesErrorUpdatedAt;
      const dialogErrorVisible = isOpen && showManageTemplatesDialog && templates.length === 0;
      if (!dialogErrorVisible) {
        toast.error(t("templateLoadError"));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templatesErrorUpdatedAt]);

  const fetchTemplates = () => templatesQuery.refetch();

  const createTemplateMutation = useMutation({
    mutationFn: createStreamTemplate,
    onSuccess: () => {
      toast.success(t("templateCreateSuccess"));
      setShowSaveTemplateDialog(false);
      setNewTemplateName("");
      void queryClient.invalidateQueries({ queryKey: TEMPLATES_QUERY_KEY });
    },
    onError: (mutationError) => {
      // 後端模板數量達上限回 400 + TEMPLATE_LIMIT_REACHED。
      const { status, code } = (mutationError ?? {}) as Partial<HttpClientError>;
      if (status === 400 && code === "TEMPLATE_LIMIT_REACHED") {
        toast.error(t("templateLimitReached"));
        return;
      }
      toast.error(t("templateCreateError"));
    },
  });

  const handleCreateTemplate = () => {
    createTemplateMutation.mutate(
      omitUndefined<CreateStreamTemplatePayload>({
        templateName: newTemplateName,
        // 後端 schema 會 trim；空白標題已在 UI 擋下。
        title: title.trim(),
        gameId: selectedGame?.id,
        // 一併存 gameName，載入模板時才能顯示分類名稱。
        gameName: selectedGame?.name,
        tags,
      })
    );
  };

  const deleteTemplateMutation = useMutation({
    mutationFn: deleteStreamTemplate,
    onSuccess: (_data, id) => {
      toast.success(t("templateDeleteSuccess"));
      queryClient.setQueryData<Template[]>(TEMPLATES_QUERY_KEY, (old) =>
        (old ?? []).filter((tpl) => tpl.id !== id)
      );
    },
    onError: () => {
      toast.error(t("templateDeleteError"));
    },
  });

  const handleDeleteTemplate = (id: string) => {
    if (!confirm(t("deleteTemplateConfirm"))) return;
    deleteTemplateMutation.mutate(id);
  };

  const templateActionLoading =
    createTemplateMutation.isPending || deleteTemplateMutation.isPending;

  const loadTemplate = (template: Template) => {
    if (!applyTemplate(template)) return;
    setShowManageTemplatesDialog(false);
    toast.success(t("templateLoaded"));
  };

  return {
    templates,
    loadingTemplates,
    templatesLoadFailed,
    fetchTemplates,
    showSaveTemplateDialog,
    setShowSaveTemplateDialog,
    showManageTemplatesDialog,
    setShowManageTemplatesDialog,
    newTemplateName,
    setNewTemplateName,
    handleCreateTemplate,
    handleDeleteTemplate,
    templateActionLoading,
    loadTemplate,
  };
}
