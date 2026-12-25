"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import {
  X,
  Save,
  Search,
  Tag,
  Loader2,
  AlertCircle,
  FolderOpen,
  Plus,
  Trash2,
  MoreHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import { getApiUrl } from "@/lib/api/getApiUrl";
import { fetchWithRefresh } from "@/lib/api/httpClient";

interface ChannelSettings {
  title: string;
  gameId: string;
  gameName: string;
  tags: string[];
  language: string;
}

interface Game {
  id: string;
  name: string;
  boxArtUrl: string;
}

interface Template {
  id: string;
  templateName: string;
  title: string;
  // DB 欄位可為 null（舊模板可能只存了 gameId）。
  gameId: string | null;
  gameName: string | null;
  tags: string[];
  language: string;
}

// 第 6 輪審查 CP N2：後端 Twitch 授權失效回 403 + code TWITCH_REAUTH_REQUIRED。
async function isTwitchReauthRequired(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const body: unknown = await res.json();
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { code?: unknown }).code === "TWITCH_REAUTH_REQUIRED"
    );
  } catch {
    return false;
  }
}

interface StreamSettingsEditorProps {
  isOpen: boolean;
  onClose: () => void;
}

export function StreamSettingsEditor({ isOpen, onClose }: StreamSettingsEditorProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tCommon = useTranslations("common");

  const [settings, setSettings] = useState<ChannelSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Form state
  const [title, setTitle] = useState("");
  const [selectedGame, setSelectedGame] = useState<Game | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");

  // Game search
  const [gameQuery, setGameQuery] = useState("");
  const [gameResults, setGameResults] = useState<Game[]>([]);
  const [searchingGames, setSearchingGames] = useState(false);
  const [gameSearchFailed, setGameSearchFailed] = useState(false);

  // Templates state
  const [templates, setTemplates] = useState<Template[]>([]);
  const [showSaveTemplateDialog, setShowSaveTemplateDialog] = useState(false);
  const [showManageTemplatesDialog, setShowManageTemplatesDialog] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState("");
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  // VK（ERR-6）：模板載入失敗不可吞掉假裝沒有模板
  const [templatesLoadFailed, setTemplatesLoadFailed] = useState(false);
  const [templateActionLoading, setTemplateActionLoading] = useState(false);

  // Fetch current settings
  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    const fetchSettings = async () => {
      setLoading(true);
      setError(null);
      // MM：重置殘留舊值，載入失敗時儲存鈕停用，避免送出空 tags 清空標籤
      setSettings(null);
      setTitle("");
      setSelectedGame(null);
      setGameQuery(""); // SK：清殘字避免 SF 未選分類鎖住儲存
      setTags([]);
      setTagInput(""); // TT：清殘字
      try {
        // 使用 getApiUrl 取得完整後端 URL
        const res = await fetchWithRefresh(getApiUrl("/api/streamer/settings"), {
          credentials: "include",
        });
        if (!res.ok) {
          // 第 6 輪審查 CP N2：Twitch 授權失效（403 + TWITCH_REAUTH_REQUIRED）
          // 顯示重新登入提示，而不是泛用載入錯誤。
          if (await isTwitchReauthRequired(res)) {
            if (!cancelled) setError(t("reauthRequired"));
            return;
          }
          throw new Error(`Error ${res.status}: ${res.statusText}`);
        }
        const data = await res.json();
        if (cancelled) return;
        setSettings(data);
        setTitle(data.title || "");
        setSelectedGame(
          data.gameId ? { id: data.gameId, name: data.gameName, boxArtUrl: "" } : null
        );
        setTags(data.tags || []);
      } catch (err) {
        if (cancelled) return;
        console.error("Failed to load settings:", err);
        setError(`${t("loadError")} (${(err as Error).message || "Unknown error"})`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchSettings();
    return () => {
      cancelled = true;
    };
  }, [isOpen, t]);

  // Search games
  const searchSeqRef = useRef(0);
  const searchGames = useCallback(async (query: string) => {
    // 第 6 輪審查 GM：序號防舊回應蓋掉新結果（刪字後清單又跑出來）
    const seq = ++searchSeqRef.current;
    if (query.length < 2) {
      setGameResults([]);
      setSearchingGames(false);
      return;
    }

    setSearchingGames(true);
    setGameSearchFailed(false);
    try {
      // 使用 getApiUrl 取得完整後端 URL
      const res = await fetchWithRefresh(
        getApiUrl(`/api/streamer/games/search?q=${encodeURIComponent(query)}`),
        {
          credentials: "include",
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (seq === searchSeqRef.current) setGameResults(data);
      } else if (seq === searchSeqRef.current) {
        // 第 6 輪審查 LP/LZ：上游失敗顯示搜尋失敗並清舊結果，不偽裝成查無結果
        setGameSearchFailed(true);
        setGameResults([]);
      }
    } catch {
      if (seq === searchSeqRef.current) {
        setGameSearchFailed(true);
        setGameResults([]);
      }
    } finally {
      if (seq === searchSeqRef.current) setSearchingGames(false);
    }
  }, []);

  // Debounce game search
  useEffect(() => {
    const timer = setTimeout(() => {
      // 第 6 輪審查 GN：空字串也要呼叫，遞增序號並清空清單，
      // 否則舊回應會把清單帶回來
      searchGames(gameQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [gameQuery, searchGames]);

  // Handle tag input
  const handleTagKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && tagInput.trim()) {
      // TJ：IME 組字 Enter 不送出
      e.preventDefault();
      if (tags.length >= 10) {
        toast.error(t("tagsHint"));
        return;
      }
      // 第 6 輪審查 BK：Twitch tag 只能英數字（後端 schema 同步驗證），
      // 前端先擋，避免儲存時只看到通用錯誤。
      // 第 6 輪審查 EF：接受組合記號（\p{M}，印地/泰文），NFC 後以 code point 數比上限，
      // 與後端 schema 一致。
      const newTag = tagInput.trim().normalize("NFC");
      if (Array.from(newTag).length > 25 || !/^[\p{L}\p{M}\p{N}]+$/u.test(newTag)) {
        toast.error(t("tagsInvalid"));
        return;
      }
      if (!tags.includes(newTag)) {
        setTags([...tags, newTag]);
      }
      setTagInput("");
    }
  };

  const removeTag = (tagToRemove: string) => {
    setTags(tags.filter((tag) => tag !== tagToRemove));
  };

  const fetchTemplates = useCallback(async () => {
    setLoadingTemplates(true);
    try {
      // 使用 getApiUrl 取得完整後端 URL
      const res = await fetchWithRefresh(getApiUrl("/api/streamer/templates"), {
        credentials: "include",
      });
      if (!res.ok) throw new Error(`Failed to load templates: ${res.status}`);
      const data = await res.json();
      setTemplates(data);
      setTemplatesLoadFailed(false);
    } catch {
      // VK（ERR-6）：失敗要讓使用者知道並可在模板管理裡重試，
      // 不能靜默顯示「尚無儲存的模板」
      setTemplatesLoadFailed(true);
      toast.error(t("templateLoadError"));
    } finally {
      setLoadingTemplates(false);
    }
  }, [t]);

  // Fetch templates when dialog opens
  useEffect(() => {
    if (isOpen) {
      fetchTemplates();
    }
  }, [isOpen, fetchTemplates]);

  const handleCreateTemplate = async () => {
    setTemplateActionLoading(true);
    try {
      // 使用 getApiUrl 取得完整後端 URL
      const res = await fetchWithRefresh(getApiUrl("/api/streamer/templates"), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          templateName: newTemplateName,
          // 第 6 輪審查 CP N1：後端 schema 會 trim；空白標題已在 UI 擋下。
          title: title.trim(),
          gameId: selectedGame?.id,
          // 第 6 輪審查 BK N4：一併存 gameName，載入模板時才能顯示分類名稱。
          gameName: selectedGame?.name,
          tags,
        }),
      });

      if (!res.ok) {
        // 第 6 輪審查 DL N1：後端模板數量達上限回 400 + TEMPLATE_LIMIT_REACHED。
        if (res.status === 400) {
          const body: unknown = await res.json().catch(() => null);
          if (
            typeof body === "object" &&
            body !== null &&
            (body as { code?: unknown }).code === "TEMPLATE_LIMIT_REACHED"
          ) {
            toast.error(t("templateLimitReached"));
            return;
          }
        }
        throw new Error("Failed to create template");
      }

      toast.success(t("templateCreateSuccess"));
      setShowSaveTemplateDialog(false);
      setNewTemplateName("");
      fetchTemplates();
    } catch {
      toast.error(t("templateCreateError"));
    } finally {
      setTemplateActionLoading(false);
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    if (!confirm(t("deleteTemplateConfirm"))) return;

    setTemplateActionLoading(true);
    try {
      // 使用 getApiUrl 取得完整後端 URL
      const res = await fetchWithRefresh(getApiUrl(`/api/streamer/templates/${id}`), {
        method: "DELETE",
        credentials: "include",
      });

      if (!res.ok) throw new Error("Failed to delete");

      toast.success(t("templateDeleteSuccess"));
      setTemplates(templates.filter((tpl) => tpl.id !== id));
    } catch {
      toast.error(t("templateDeleteError"));
    } finally {
      setTemplateActionLoading(false);
    }
  };

  const loadTemplate = (template: Template) => {
    // 第 6 輪審查 OK：settings 載入中套用範本會被 fetchSettings 回來後
    // 的頻道現值覆蓋，卻已跳「已套用」提示，儲存送出的是原設定。
    if (loading) return;
    setTitle(template.title);
    // 第 6 輪審查 BK N4：只要有 gameId 就套用；舊模板缺 gameName 時以 gameId
    // 顯示（儲存只送 id，不受影響），避免分類被靜默清空。
    if (template.gameId) {
      setSelectedGame({
        id: template.gameId,
        name: template.gameName ?? template.gameId,
        boxArtUrl: "", // 模板中可能沒有圖片 URL，這沒關係
      });
    } else {
      setSelectedGame(null);
    }
    setGameQuery("");
    setTags(template.tags || []);
    setTagInput(""); // TT
    setShowManageTemplatesDialog(false);
    toast.success(t("templateLoaded"));
  };

  // 第 6 輪審查 CP N1：後端 title 為 trim 後 min(1)，空白標題會讓整包 400。
  // 只有「有變更且非空」才送 title；使用者把標題清空時停用儲存並提示原因。
  // 建模板時 title 必填，空白一律停用。
  const trimmedTitle = title.trim();
  const isTitleBlank = trimmedTitle.length === 0;
  const isTitleChanged = trimmedTitle !== (settings?.title ?? "").trim();
  const isSaveBlockedByTitle = isTitleBlank && isTitleChanged;
  // SF：打了字未選分類不可儲存（會誤清 Twitch 分類/存無分類範本）
  const isGameUnselected = !selectedGame && gameQuery.trim().length > 0;
  const isTagPending = tagInput.trim().length > 0; // TT：打了標籤未按 Enter 不可儲存

  // Save settings
  const handleSave = async () => {
    if (isSaveBlockedByTitle || isGameUnselected || isTagPending || error || !settings) return;
    setSaving(true);
    try {
      // 使用 getApiUrl 取得完整後端 URL
      const res = await fetchWithRefresh(getApiUrl("/api/streamer/settings"), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // 第 6 輪審查 CP N1：未變更或空白時不送（undefined 會被 JSON 省略）。
          title: isTitleChanged && !isTitleBlank ? trimmedTitle : undefined,
          // 第 6 輪審查 CG N3：原本有分類、現在清空時送 ""，後端轉給 Twitch
          // 移除分類；原本就沒分類則不送（undefined 會被 JSON 省略）。
          gameId: selectedGame ? selectedGame.id : settings?.gameId ? "" : undefined,
          tags,
        }),
      });

      if (!res.ok) {
        // 第 6 輪審查 CP N2：Twitch 授權失效時提示重新登入。
        if (await isTwitchReauthRequired(res)) {
          toast.error(t("reauthRequired"));
          return;
        }
        throw new Error("Failed to save");
      }

      toast.success(t("saveSuccess"));
      onClose();
    } catch {
      toast.error(t("saveError"));
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div className="bg-gray-900 rounded-2xl w-full max-w-2xl mx-4 max-h-[90vh] overflow-hidden shadow-2xl border border-gray-700">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-gray-700">
          <div className="flex items-center gap-3">
            <h2 className="text-xl font-semibold text-white">{t("title")}</h2>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setShowManageTemplatesDialog(true)}
                disabled={loading}
                className="p-1.5 text-gray-400 hover:text-purple-400 hover:bg-purple-500/10 rounded-lg transition-colors disabled:opacity-40 disabled:pointer-events-none"
                title={t("manageTemplates")}
              >
                <FolderOpen className="w-4 h-4" />
              </button>
            </div>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-800 transition-colors">
            <X className="w-5 h-5 text-gray-400" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto max-h-[calc(90vh-180px)]">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center py-12 text-red-400">
              <AlertCircle className="w-12 h-12 mb-4" />
              <p>{error}</p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Template Loader */}
              {templates.length > 0 && (
                <div className="flex items-center gap-3 p-3 bg-purple-500/10 border border-purple-500/20 rounded-lg">
                  <FolderOpen className="w-4 h-4 text-purple-400" />
                  <select
                    className="bg-transparent text-sm text-purple-200 focus:outline-none w-full cursor-pointer"
                    onChange={(e) => {
                      const template = templates.find((t) => t.id === e.target.value);
                      if (template) loadTemplate(template);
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
              )}

              {/* Stream Title */}
              <div>
                <label className="block text-sm font-medium text-gray-300 mb-2">
                  {t("streamTitle")}
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={140}
                  placeholder={t("streamTitlePlaceholder")}
                  className="w-full px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                             text-white placeholder-gray-500 focus:border-purple-500 focus:ring-1
                             focus:ring-purple-500 transition-colors"
                />
                <p className="mt-1 text-xs text-gray-500">
                  {title.length}/140 {t("streamTitleHint")}
                </p>
                {/* 第 6 輪審查 CP N1：空白標題無法儲存/建模板，說明原因 */}
                {isTitleBlank && (
                  <p role="alert" className="mt-1 text-xs text-red-400">
                    {t("titleRequired")}
                  </p>
                )}
              </div>

              {/* Game Category */}
              <div className="relative">
                <label className="block text-sm font-medium text-gray-300 mb-2">
                  {t("gameCategory")}
                </label>
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500" />
                  <input
                    type="text"
                    value={selectedGame ? selectedGame.name : gameQuery}
                    onChange={(e) => {
                      setGameQuery(e.target.value);
                      if (selectedGame) setSelectedGame(null);
                    }}
                    placeholder={t("gameCategoryPlaceholder")}
                    maxLength={100}
                    className="w-full pl-10 pr-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                               text-white placeholder-gray-500 focus:border-purple-500 focus:ring-1
                               focus:ring-purple-500 transition-colors"
                  />
                  {searchingGames && (
                    <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-5 h-5 text-purple-400 animate-spin" />
                  )}
                </div>

                {isGameUnselected && (
                  <p role="alert" className="mt-1 text-sm text-red-400">
                    {t("selectGameRequired")}
                  </p>
                )}
                {gameSearchFailed && !selectedGame && (
                  <p className="mt-1 text-sm text-red-400">{t("gameSearchFailed")}</p>
                )}

                {/* Game search results */}
                {gameResults.length > 0 && !selectedGame && (
                  <div className="absolute z-10 w-full mt-1 bg-gray-800 border border-gray-600 rounded-lg shadow-lg max-h-60 overflow-y-auto">
                    {gameResults.map((game) => (
                      <button
                        key={game.id}
                        onClick={() => {
                          setSelectedGame(game);
                          setGameQuery("");
                          setGameResults([]);
                        }}
                        className="w-full flex items-center gap-3 p-3 hover:bg-gray-700 transition-colors text-left"
                      >
                        {game.boxArtUrl && (
                          <Image
                            src={game.boxArtUrl}
                            alt={game.name}
                            width={32}
                            height={40}
                            className="w-8 h-10 rounded"
                          />
                        )}
                        <span className="text-white">{game.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Tags */}
              <div>
                <label className="block text-sm font-medium text-gray-300 mb-2">{t("tags")}</label>
                <div className="flex flex-wrap gap-2 mb-2">
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 px-3 py-1 bg-purple-500/20
                                 text-purple-300 rounded-full text-sm border border-purple-500/30"
                    >
                      <Tag className="w-3 h-3" />
                      {tag}
                      <button
                        onClick={() => removeTag(tag)}
                        className="ml-1 hover:text-red-400 transition-colors"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
                <input
                  type="text"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={handleTagKeyDown}
                  placeholder={t("tagsPlaceholder")}
                  disabled={tags.length >= 10}
                  className="w-full px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                             text-white placeholder-gray-500 focus:border-purple-500 focus:ring-1
                             focus:ring-purple-500 transition-colors disabled:opacity-50"
                />
                <p className="mt-1 text-xs text-gray-500">
                  {tags.length}/10 {t("tagsHint")}
                </p>
                {isTagPending && (
                  <p role="alert" className="mt-1 text-sm text-red-400">
                    {t("pressEnterToAddTag")}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between p-6 border-t border-gray-700 bg-gray-800/50">
          <button
            onClick={() => setShowSaveTemplateDialog(true)}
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
              onClick={handleSave}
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
              className="flex items-center gap-2 px-6 py-2 bg-purple-600 hover:bg-purple-500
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
      </div>

      {/* Save Template Dialog */}
      {showSaveTemplateDialog && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-gray-900 rounded-xl w-full max-w-sm p-6 shadow-2xl border border-gray-700">
            <h3 className="text-lg font-semibold text-white mb-4">{t("saveAsTemplate")}</h3>
            <input
              type="text"
              value={newTemplateName}
              onChange={(e) => setNewTemplateName(e.target.value)}
              placeholder={t("templateNamePlaceholder")}
              // 第 6 輪審查 DL N1：與後端 schema templateName max(80) 對齊。
              maxLength={80}
              className="w-full px-4 py-2 bg-gray-800 border border-gray-600 rounded-lg
                       text-white placeholder-gray-500 mb-4 focus:ring-1 focus:ring-purple-500"
              autoFocus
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
                className="px-3 py-1.5 bg-purple-600 text-white rounded-lg hover:bg-purple-500 disabled:opacity-50"
              >
                {tCommon("save")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manage Templates Dialog */}
      {showManageTemplatesDialog && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-gray-900 rounded-xl w-full max-w-md p-6 shadow-2xl border border-gray-700 max-h-[80vh] flex flex-col">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-white">{t("manageTemplates")}</h3>
              <button
                onClick={() => setShowManageTemplatesDialog(false)}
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
                <div className="text-center py-8" role="alert">
                  <p className="text-red-400 mb-4">{t("templateLoadError")}</p>
                  <button
                    onClick={() => void fetchTemplates()}
                    className="px-4 py-2 bg-purple-600 hover:bg-purple-700 rounded-lg text-sm transition-colors"
                  >
                    {tCommon("retry")}
                  </button>
                </div>
              ) : templates.length === 0 ? (
                <p className="text-center text-gray-500 py-8">{t("noTemplates")}</p>
              ) : (
                templates.map((tpl) => (
                  <div
                    key={tpl.id}
                    className="flex items-center justify-between p-3 bg-gray-800 rounded-lg group"
                  >
                    <div className="overflow-hidden">
                      <p className="font-medium text-white truncate">{tpl.templateName}</p>
                      <p className="text-xs text-gray-400 truncate">{tpl.title}</p>
                    </div>
                    <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        onClick={() => loadTemplate(tpl)}
                        className="p-1.5 text-gray-400 hover:text-purple-400"
                        title={t("loadTemplate")}
                      >
                        <FolderOpen className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDeleteTemplate(tpl.id)}
                        disabled={templateActionLoading}
                        className="p-1.5 text-gray-400 hover:text-red-400"
                        title={t("deleteTemplate")}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
